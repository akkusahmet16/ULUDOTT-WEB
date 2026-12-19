import { createReadStream, lstatSync, realpathSync } from "node:fs";
import { join, extname, basename, sep } from "node:path";
import { Readable } from "node:stream";

export const runtime = "nodejs";

const MIME_TYPES: Record<string, string> = {
  ".js": "application/javascript",
  ".mjs": "application/javascript",
  ".css": "text/css",
  ".wasm": "application/wasm",
  ".json": "application/json",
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

function getVendorRoots(): string[] {
  const cwd = process.cwd();
  return [
    join(cwd, "public", "vendor"),
    join(cwd, ".next", "standalone", "public", "vendor"),
  ];
}

function resolveVendorFile(segments: string[]): ResolvedFile | null {
  for (const seg of segments) {
    if (!isValidSegment(seg)) {
      return null;
    }
  }

  for (const root of getVendorRoots()) {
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

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ path: string[] }> },
) {
  try {
    const { path: segments } = await params;
    if (!segments || !Array.isArray(segments) || segments.length === 0) {
      return new Response("Not found", { status: 404 });
    }

    const resolved = resolveVendorFile(segments);
    if (!resolved) {
      return new Response("File not found", { status: 404 });
    }

    const nodeStream = createReadStream(resolved.filePath);
    const webStream = Readable.toWeb(nodeStream) as ReadableStream<Uint8Array>;

    const headers: Record<string, string> = {
      "Content-Type": resolved.contentType,
      "Content-Length": String(resolved.size),
      "Cache-Control": "public, max-age=86400, must-revalidate",
      "X-Content-Type-Options": "nosniff",
    };

    if (resolved.ext === ".svg") {
      headers["Content-Security-Policy"] = "sandbox";
      headers["Content-Disposition"] = `attachment; filename="${encodeURIComponent(basename(resolved.filePath))}"`;
    }

    return new Response(webStream, {
      status: 200,
      headers,
    });
  } catch {
    return new Response(null, { status: 500 });
  }
}
