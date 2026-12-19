import { createReadStream, lstatSync, realpathSync } from "node:fs";
import { join, extname, basename, sep } from "node:path";
import { Readable } from "node:stream";

export const runtime = "nodejs";

const MIME_TYPES: Record<string, string> = {
  ".pdf": "application/pdf",
  ".webp": "image/webp",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".avif": "image/avif",
  ".svg": "image/svg+xml",
  ".gif": "image/gif",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".json": "application/json",
  ".txt": "text/plain",
};

interface ResolvedFile {
  filePath: string;
  size: number;
  ext: string;
  contentType: string;
}

function isValidSegment(seg: string): boolean {
  if (!seg || seg.startsWith(".")) return false;
  if (
    seg.includes("..") ||
    seg.includes("/") ||
    seg.includes("\\") ||
    seg.includes("\0") ||
    /[\u0000-\u001f\u007f]/u.test(seg)
  ) {
    return false;
  }
  return true;
}

function getUploadRoots(): string[] {
  const cwd = process.cwd();
  const roots: string[] = [];
  const configured = process.env.ULUDOTT_UPLOADS_DIR?.trim();
  if (configured && configured.startsWith("/")) {
    roots.push(configured);
  }
  roots.push(
    join(cwd, "public", "uploads"),
    join(cwd, ".next", "standalone", "public", "uploads"),
  );
  return roots;
}

function resolveUploadFile(segments: string[]): ResolvedFile | null {
  for (const seg of segments) {
    if (!isValidSegment(seg)) {
      return null;
    }
  }

  for (const root of getUploadRoots()) {
    let realRoot: string;
    try {
      const rootStat = lstatSync(root);
      if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) continue;
      realRoot = realpathSync(root);
    } catch {
      continue;
    }

    let current = root;
    let valid = true;
    let leafStat: ReturnType<typeof lstatSync> | null = null;

    for (let i = 0; i < segments.length; i++) {
      current = join(current, segments[i]);
      try {
        const st = lstatSync(current);
        if (st.isSymbolicLink()) {
          valid = false;
          break;
        }
        if (i === segments.length - 1) {
          leafStat = st;
        } else if (!st.isDirectory()) {
          valid = false;
          break;
        }
      } catch {
        valid = false;
        break;
      }
    }

    if (!valid || !leafStat || !leafStat.isFile()) {
      continue;
    }

    let realTarget: string;
    try {
      realTarget = realpathSync(current);
    } catch {
      continue;
    }

    if (!realTarget.startsWith(realRoot + sep)) {
      continue;
    }

    const ext = extname(realTarget).toLowerCase();
    const contentType = MIME_TYPES[ext];
    if (!contentType) {
      return null;
    }

    return {
      filePath: realTarget,
      size: leafStat.size,
      ext,
      contentType,
    };
  }

  return null;
}

function buildHeaders(
  resolved: ResolvedFile,
  isDownload: boolean,
  contentLength: number,
  extra?: Record<string, string>,
): Record<string, string> {
  const fileBase = basename(resolved.filePath);
  const isSvg = resolved.ext === ".svg";
  const forceDownload = isDownload || isSvg;
  const safeDisposition = forceDownload
    ? `attachment; filename="${encodeURIComponent(fileBase)}"`
    : "inline";

  const headers: Record<string, string> = {
    "Content-Type": resolved.contentType,
    "Content-Length": String(contentLength),
    "Cache-Control": "public, max-age=86400, must-revalidate",
    "Accept-Ranges": "bytes",
    "Content-Disposition": safeDisposition,
    "X-Content-Type-Options": "nosniff",
    ...extra,
  };

  if (isSvg) {
    headers["Content-Security-Policy"] = "sandbox";
  }

  return headers;
}

type ParsedRange =
  | { kind: "none" }
  | { kind: "invalid" }
  | { kind: "ok"; start: number; end: number };

function parseByteRange(rangeHeader: string | null, totalSize: number): ParsedRange {
  if (!rangeHeader) return { kind: "none" };
  const trimmed = rangeHeader.trim();
  if (!trimmed.toLowerCase().startsWith("bytes=")) {
    return { kind: "none" };
  }

  const spec = trimmed.slice(6).trim();
  if (!spec || spec.includes(",")) {
    return { kind: "invalid" };
  }

  const match = /^(\d*)-(\d*)$/.exec(spec);
  if (!match) {
    return { kind: "invalid" };
  }

  const [, startStr, endStr] = match;
  if (!startStr && !endStr) {
    return { kind: "invalid" };
  }

  if (totalSize <= 0) {
    return { kind: "invalid" };
  }

  // Suffix range: bytes=-N
  if (!startStr && endStr) {
    const suffixLength = Number.parseInt(endStr, 10);
    if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) {
      return { kind: "invalid" };
    }
    const start = Math.max(totalSize - suffixLength, 0);
    return { kind: "ok", start, end: totalSize - 1 };
  }

  const start = Number.parseInt(startStr, 10);
  if (!Number.isSafeInteger(start) || start < 0 || start >= totalSize) {
    return { kind: "invalid" };
  }

  if (!endStr) {
    return { kind: "ok", start, end: totalSize - 1 };
  }

  const rawEnd = Number.parseInt(endStr, 10);
  if (!Number.isSafeInteger(rawEnd) || rawEnd < start) {
    return { kind: "invalid" };
  }

  const end = Math.min(rawEnd, totalSize - 1);
  return { kind: "ok", start, end };
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ path: string[] }> },
) {
  try {
    const { path: segments } = await params;
    if (!segments || !Array.isArray(segments) || segments.length === 0) {
      return new Response("Not found", { status: 404 });
    }

    const resolved = resolveUploadFile(segments);
    if (!resolved) {
      return new Response("File not found", { status: 404 });
    }

    const totalSize = resolved.size;
    const url = new URL(request.url);
    const isDownload = url.searchParams.has("download");
    const parsedRange = parseByteRange(request.headers.get("range"), totalSize);

    if (parsedRange.kind === "invalid") {
      return new Response(null, {
        status: 416,
        headers: {
          "Content-Range": `bytes */${totalSize}`,
          "Accept-Ranges": "bytes",
          "X-Content-Type-Options": "nosniff",
        },
      });
    }

    if (parsedRange.kind === "ok") {
      const { start, end } = parsedRange;
      const chunkSize = end - start + 1;
      const nodeStream = createReadStream(resolved.filePath, { start, end });
      const webStream = Readable.toWeb(nodeStream) as ReadableStream<Uint8Array>;

      return new Response(webStream, {
        status: 206,
        headers: buildHeaders(resolved, isDownload, chunkSize, {
          "Content-Range": `bytes ${start}-${end}/${totalSize}`,
        }),
      });
    }

    const nodeStream = createReadStream(resolved.filePath);
    const webStream = Readable.toWeb(nodeStream) as ReadableStream<Uint8Array>;

    return new Response(webStream, {
      status: 200,
      headers: buildHeaders(resolved, isDownload, totalSize),
    });
  } catch {
    return new Response(null, { status: 500 });
  }
}

export async function HEAD(
  request: Request,
  { params }: { params: Promise<{ path: string[] }> },
) {
  try {
    const { path: segments } = await params;
    if (!segments || !Array.isArray(segments) || segments.length === 0) {
      return new Response(null, { status: 404 });
    }

    const resolved = resolveUploadFile(segments);
    if (!resolved) {
      return new Response(null, { status: 404 });
    }

    const url = new URL(request.url);
    const isDownload = url.searchParams.has("download");

    return new Response(null, {
      status: 200,
      headers: buildHeaders(resolved, isDownload, resolved.size),
    });
  } catch {
    return new Response(null, { status: 500 });
  }
}
