import "server-only";
import { existsSync } from "node:fs";
import { lstat, mkdir, readdir, realpath, unlink, writeFile } from "node:fs/promises";
import { join, extname, basename, dirname, resolve, sep } from "node:path";
import sharp from "sharp";
import type {
  SiteAsset,
  SiteAssetKind,
  SiteAssetScope,
} from "../domain/site-asset.ts";

const roots: Record<SiteAssetScope, string[]> = {
  all: [
    "/uploads/",
    "/community/",
    "/theme/reference/",
  ],
  uploads: [
    "/uploads/",
  ],
  people: [
    "/community/03-hakkimizda/people/",
    "/theme/reference/people/",
    "/uploads/people/",
  ],
  games: [
    "/community/06-oyunlar/",
    "/uploads/games/",
  ],
  ulujam: [
    "/community/02-ulujam/",
    "/uploads/ulujam/",
  ],
  sponsors: [
    "/community/01-anasayfa/sponsorlar/",
    "/uploads/sponsors/",
  ],
  places: [
    "/community/03-hakkimizda/places/",
    "/uploads/places/",
  ],
  events: [
    "/community/04-etkinlikler/",
    "/community/05-etkinlikler/",
    "/uploads/events/",
  ],
  fanzin: [
    "/uploads/fanzin/",
    "/uploads/",
  ],
  homepage: [
    "/community/01-anasayfa/",
    "/uploads/homepage/",
  ],
  general: [
    "/uploads/general/",
    "/uploads/",
    "/community/",
  ],
};

const MAX_IMAGE_BYTES = 15 * 1024 * 1024; // 15 MiB
const MAX_VIDEO_BYTES = 100 * 1024 * 1024; // 100 MiB
const MAX_DOC_BYTES = 100 * 1024 * 1024; // 100 MiB (Fanzin ve yüksek çözünürlüklü dijital baskı PDF'leri için)
const MAX_INPUT_PIXELS = 25_000_000;
const MAX_DIMENSION = 6000;

const MP4_BRANDS = new Set([
  "isom",
  "iso2",
  "iso3",
  "iso4",
  "iso5",
  "iso6",
  "mp41",
  "mp42",
  "avc1",
  "M4V ",
  "M4A ",
  "dash",
  "mp71",
  "MSNV",
]);

const QUICKTIME_ATOMS = new Set(["moov", "mdat", "wide", "free", "skip", "pnot"]);

function slugifyFilename(name: string): string {
  const map: Record<string, string> = {
    ç: "c",
    Ç: "c",
    ğ: "g",
    Ğ: "g",
    ı: "i",
    İ: "i",
    ö: "o",
    Ö: "o",
    ş: "s",
    Ş: "s",
    ü: "u",
    Ü: "u",
  };
  const transliterated = name.replace(
    /[çÇğĞıİöÖşŞüÜ]/g,
    (c) => map[c] ?? c,
  );
  return transliterated
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "-")
    .replace(/-+/g, "-")
    .slice(0, 40)
    .replace(/^-|-$/g, "");
}

function kindOf(path: string): SiteAssetKind | null {
  const ext = extname(path).toLowerCase();
  if ([".webp", ".png", ".jpg", ".jpeg", ".avif", ".svg", ".gif"].includes(ext))
    return "image";
  if ([".mp4", ".webm", ".mov"].includes(ext)) return "video";
  if ([".pdf"].includes(ext)) return "document";
  return null;
}

function hasPdfMagicBytes(buffer: Buffer): boolean {
  return (
    buffer.length >= 5 &&
    buffer[0] === 0x25 && // '%'
    buffer[1] === 0x50 && // 'P'
    buffer[2] === 0x44 && // 'D'
    buffer[3] === 0x46 && // 'F'
    buffer[4] === 0x2d    // '-'
  );
}

function detectVideoExtension(buffer: Buffer): ".mp4" | ".webm" | ".mov" | null {
  // WebM / Matroska EBML header
  if (
    buffer.length >= 4 &&
    buffer[0] === 0x1a &&
    buffer[1] === 0x45 &&
    buffer[2] === 0xdf &&
    buffer[3] === 0xa3
  ) {
    return ".webm";
  }

  // ISO BMFF / QuickTime container
  if (buffer.length >= 12) {
    const atomType = buffer.toString("ascii", 4, 8);
    if (atomType === "ftyp") {
      const brand = buffer.toString("ascii", 8, 12);
      if (brand === "qt  ") {
        return ".mov";
      }
      if (MP4_BRANDS.has(brand)) {
        return ".mp4";
      }
    } else if (QUICKTIME_ATOMS.has(atomType)) {
      return ".mov";
    }
  }

  return null;
}

function resolveUploadRoot(defaultPublicRoot?: string): string {
  if (defaultPublicRoot) return resolve(defaultPublicRoot);
  const cwd = process.cwd();
  const primary = join(cwd, "public");
  if (existsSync(primary)) return primary;
  const standalone = join(cwd, ".next", "standalone", "public");
  if (existsSync(standalone)) return standalone;
  return primary;
}

function getConfiguredRoots(publicRoot?: string): string[] {
  if (publicRoot) return [resolve(publicRoot)];
  const cwd = process.cwd();
  const candidates = [
    join(cwd, "public"),
    join(cwd, ".next", "standalone", "public"),
  ];
  const unique = new Set<string>();
  for (const c of candidates) {
    unique.add(resolve(c));
  }
  return Array.from(unique);
}

function isSafeRelativeSegments(segments: string[]): boolean {
  for (const segment of segments) {
    if (
      !segment ||
      segment === "." ||
      segment === ".." ||
      segment.includes("/") ||
      segment.includes("\\") ||
      /[%\\?#\u0000-\u001f\u007f]/u.test(segment)
    ) {
      return false;
    }
  }
  return segments.length > 0;
}

function getExternalUploadsDir(): string | null {
  const configured = process.env.ULUDOTT_UPLOADS_DIR?.trim();
  if (!configured || !configured.startsWith("/")) return null;
  return resolve(configured);
}

export async function uploadSiteAsset(
  scope: SiteAssetScope,
  file: File,
  publicRoot?: string,
): Promise<SiteAsset> {
  if (!roots[scope]) {
    throw Error("Geçersiz medya kapsamı");
  }
  if (!file || typeof file.size !== "number" || file.size <= 0) {
    throw Error("Dosya zorunludur");
  }
  if (file.size > MAX_DOC_BYTES) {
    throw Error("Dosya boyutu en fazla 100 MiB olabilir");
  }

  const root = resolveUploadRoot(publicRoot);
  const uploadFolder = scope === "all" ? "general" : scope;
  const rawBase = slugifyFilename(basename(file.name, extname(file.name)));
  const safeBase = rawBase || "dosya";
  const ext = extname(file.name).toLowerCase();
  const mime = (file.type || "").toLowerCase();

  // Reject unsafe SVG uploads before reading the buffer
  if (ext === ".svg" || mime === "image/svg+xml") {
    throw Error("SVG dosyaları güvenlik nedeniyle yüklenemez");
  }

  const isPdfCandidate = ext === ".pdf" || mime === "application/pdf";
  const isVideoCandidate =
    [".mp4", ".webm", ".mov"].includes(ext) || mime.startsWith("video/");

  // Check image byte limit before buffering
  if (!isPdfCandidate && !isVideoCandidate && file.size > MAX_IMAGE_BYTES) {
    throw Error("Görsel boyutu en fazla 15 MiB olabilir");
  }

  const buffer = Buffer.from(await file.arrayBuffer());

  const externalUploadsDir = publicRoot ? null : getExternalUploadsDir();
  const targetDir = externalUploadsDir
    ? join(externalUploadsDir, uploadFolder)
    : join(root, "uploads", uploadFolder);
  await mkdir(targetDir, { recursive: true, mode: 0o755 });

  // 1. PDF / Belge yüklemesi (Sıkı AND doğrulaması: uzantı + MIME + %PDF- sihirli baytları)
  if (isPdfCandidate) {
    if (ext !== ".pdf" || mime !== "application/pdf" || !hasPdfMagicBytes(buffer)) {
      throw Error("Geçersiz veya desteklenmeyen PDF dosyası");
    }
    if (buffer.length > MAX_DOC_BYTES) {
      throw Error("PDF boyutu en fazla 100 MiB olabilir");
    }
    const filename = `${Date.now()}-${safeBase}.pdf`;
    const targetPath = join(targetDir, filename);
    await writeFile(targetPath, buffer);

    const webPath = `/uploads/${uploadFolder}/${filename}`;
    return {
      path: webPath,
      name: filename,
      folder: `/uploads/${uploadFolder}`,
      kind: "document",
      size: buffer.length,
      updatedAt: new Date().toISOString(),
    };
  }

  // 2. Video yüklemesi (Sihirli bayt doğrulaması ve sabit uzantı ataması)
  if (isVideoCandidate) {
    if (buffer.length > MAX_VIDEO_BYTES) {
      throw Error("Video boyutu en fazla 100 MiB olabilir");
    }
    const detectedExt = detectVideoExtension(buffer);
    if (!detectedExt) {
      throw Error("Geçersiz veya desteklenmeyen video dosyası");
    }
    const filename = `${Date.now()}-${safeBase}${detectedExt}`;
    const targetPath = join(targetDir, filename);
    await writeFile(targetPath, buffer);
    const webPath = `/uploads/${uploadFolder}/${filename}`;
    return {
      path: webPath,
      name: filename,
      folder: `/uploads/${uploadFolder}`,
      kind: "video",
      size: buffer.length,
      updatedAt: new Date().toISOString(),
    };
  }

  // 3. Standart Görsel yüklemesi (Sharp ile WebP'ye optimize edilir)
  if (buffer.length > MAX_IMAGE_BYTES) {
    throw Error("Görsel boyutu en fazla 15 MiB olabilir");
  }

  const sharpOptions = {
    limitInputPixels: MAX_INPUT_PIXELS,
    animated: false,
    failOn: "warning" as const,
  };

  let metadata;
  try {
    metadata = await sharp(buffer, sharpOptions).metadata();
  } catch {
    throw Error("Geçersiz veya bozuk görsel dosyası");
  }

  const isAllowedAvif =
    metadata.format === "heif" && metadata.compression === "av1";
  const isAllowedFormat =
    Boolean(metadata.format) &&
    (["jpeg", "png", "webp", "avif", "gif"].includes(metadata.format!) ||
      isAllowedAvif);

  if (!isAllowedFormat) {
    throw Error("Yalnızca JPEG, PNG, WebP, AVIF ve GIF formatları kabul edilir");
  }

  if (metadata.pages && metadata.pages > 1) {
    throw Error("Çok kareli veya animasyonlu görseller kabul edilmez");
  }

  if (
    (metadata.width && metadata.width > MAX_DIMENSION) ||
    (metadata.height && metadata.height > MAX_DIMENSION) ||
    (metadata.width &&
      metadata.height &&
      metadata.width * metadata.height > MAX_INPUT_PIXELS)
  ) {
    throw Error("Görsel çözünürlüğü çok yüksek (en fazla 25 megapiksel)");
  }

  const filename = `${Date.now()}-${safeBase}.webp`;
  const targetPath = join(targetDir, filename);

  let optimizedBuffer: Buffer;
  try {
    optimizedBuffer = await sharp(buffer, sharpOptions)
      .rotate()
      .webp({ quality: 85 })
      .toBuffer();
  } catch {
    throw Error("Geçersiz veya bozuk görsel dosyası");
  }

  await writeFile(targetPath, optimizedBuffer);

  const webPath = `/uploads/${uploadFolder}/${filename}`;
  return {
    path: webPath,
    name: filename,
    folder: `/uploads/${uploadFolder}`,
    kind: "image",
    size: optimizedBuffer.length,
    updatedAt: new Date().toISOString(),
  };
}

async function resolveSafeAssetFile(
  cleanPath: string,
  rootDir: string,
): Promise<{ fullPath: string; stat: Awaited<ReturnType<typeof lstat>> }> {
  const segments = cleanPath.slice(1).split("/").filter(Boolean);
  if (!isSafeRelativeSegments(segments)) {
    throw Error("İzin verilmeyen dosya yolu");
  }

  const rootStat = await lstat(rootDir);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw Error("İzin verilmeyen dosya yolu");
  }
  const realRoot = await realpath(rootDir);

  let current = rootDir;
  for (const segment of segments) {
    current = join(current, segment);
    const st = await lstat(current);
    if (st.isSymbolicLink()) {
      throw Error("Sembolik bağlantılar silinemez");
    }
  }

  const leafStat = await lstat(current);
  const realTarget = await realpath(current);
  if (!realTarget.startsWith(realRoot + sep)) {
    throw Error("İzin verilmeyen dosya yolu");
  }

  return { fullPath: realTarget, stat: leafStat };
}

export async function deleteSiteAsset(
  path: string,
  publicRoot?: string,
): Promise<{ success: boolean; path: string }> {
  if (!path || typeof path !== "string" || !path.startsWith("/")) {
    throw Error("Geçersiz dosya yolu");
  }

  const allowedPrefixes = ["/uploads/", "/community/", "/theme/reference/"];
  const isAllowed = allowedPrefixes.some((prefix) => path.startsWith(prefix));
  if (!isAllowed) {
    throw Error("Sadece uploads ve community klasörlerindeki medya dosyaları silinebilir");
  }

  const segments = path.slice(1).split("/");
  if (!isSafeRelativeSegments(segments)) {
    throw Error("İzin verilmeyen dosya yolu");
  }

  const kind = kindOf(path);
  if (!kind) {
    throw Error("Yalnızca medya ve belge dosyaları silinebilir");
  }

  const externalUploadsDir = publicRoot ? null : getExternalUploadsDir();
  let deletedAny = false;

  if (externalUploadsDir && path.startsWith("/uploads/")) {
    const relativeUnderUploads = path.slice("/uploads".length);
    try {
      const resolved = await resolveSafeAssetFile(
        relativeUnderUploads,
        externalUploadsDir,
      );
      if (resolved.stat.isSymbolicLink()) {
        throw Error("Sembolik bağlantılar silinemez");
      }
      if (resolved.stat.isDirectory()) {
        throw Error("Klasörler doğrudan silinemez, yalnızca dosyalar silinebilir");
      }
      await unlink(resolved.fullPath);
      deletedAny = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
    }
  }

  const candidateRoots = getConfiguredRoots(publicRoot);

  for (const rootDir of candidateRoots) {
    let resolved: { fullPath: string; stat: Awaited<ReturnType<typeof lstat>> };
    try {
      resolved = await resolveSafeAssetFile(path, rootDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        continue;
      }
      throw error;
    }

    if (resolved.stat.isSymbolicLink()) {
      throw Error("Sembolik bağlantılar silinemez");
    }
    if (resolved.stat.isDirectory()) {
      throw Error("Klasörler doğrudan silinemez, yalnızca dosyalar silinebilir");
    }

    await unlink(resolved.fullPath);
    deletedAny = true;
  }

  if (!deletedAny) {
    throw Error("Dosya bulunamadı");
  }

  return { success: true, path };
}

async function checkedFile(path: string, publicRoot: string) {
  const cleanPath = path.trim().replace(/^\/+/, "/").split("?")[0].split("#")[0];
  const segments = cleanPath.slice(1).split("/").filter(Boolean);
  if (!isSafeRelativeSegments(segments)) {
    throw Error("İzin verilmeyen medya yolu");
  }
  const realRoot = await realpath(publicRoot);
  let current = publicRoot;
  for (const segment of segments) {
    current = join(current, segment);
    if ((await lstat(current)).isSymbolicLink()) {
      throw Error("İzin verilmeyen medya yolu");
    }
  }
  const realTarget = await realpath(current);
  if (!realTarget.startsWith(realRoot + sep)) {
    throw Error("İzin verilmeyen medya yolu");
  }
  return lstat(realTarget);
}

export async function assertSiteAsset(
  path: string,
  scope: SiteAssetScope,
  kind: SiteAssetKind,
  publicRoot = join(process.cwd(), "public"),
): Promise<void> {
  const cleanPath = path.trim();
  if (cleanPath.startsWith("data:") || cleanPath.startsWith("//")) {
    throw Error("İzin verilmeyen medya yolu");
  }
  if (cleanPath.startsWith("http://") || cleanPath.startsWith("https://")) {
    return;
  }
  const normalizedPath = cleanPath.replace(/^\/+/, "/");
  const allowedRoots = roots[scope] ?? [];
  if (
    !allowedRoots.some((root) => normalizedPath.startsWith(root)) ||
    kindOf(normalizedPath) !== kind
  )
    throw Error("İzin verilmeyen medya yolu");
  try {
    const externalUploadsDir =
      arguments.length >= 4 ? null : getExternalUploadsDir();
    let stat;
    if (externalUploadsDir && normalizedPath.startsWith("/uploads/")) {
      try {
        stat = await checkedFile(
          normalizedPath.slice("/uploads".length),
          externalUploadsDir,
        );
      } catch {
        const root = resolveUploadRoot(publicRoot);
        try {
          stat = await checkedFile(normalizedPath, root);
        } catch {
          stat = await checkedFile(normalizedPath, publicRoot);
        }
      }
    } else {
      const root = resolveUploadRoot(publicRoot);
      try {
        stat = await checkedFile(normalizedPath, root);
      } catch {
        stat = await checkedFile(normalizedPath, publicRoot);
      }
    }
    if (!stat.isFile())
      throw Error("Dosya yok");
  } catch {
    throw Error("Medya dosyası bulunamadı veya izin verilmiyor");
  }
}

export async function listSiteAssets(
  scope: SiteAssetScope = "all",
  publicRoot = join(process.cwd(), "public"),
): Promise<SiteAsset[]> {
  const result: SiteAsset[] = [];
  const seenPaths = new Set<string>();

  async function walk(path: string) {
    let entries: string[] = [];
    try {
      entries = await readdir(join(publicRoot, path));
    } catch {
      return;
    }
    for (const name of entries) {
      const child = `${path}/${name}`;
      try {
        const stat = await lstat(join(publicRoot, child));
        if (stat.isSymbolicLink()) continue;
        if (stat.isDirectory()) {
          await walk(child);
        } else if (stat.isFile()) {
          const kind = kindOf(child);
          if (kind && !seenPaths.has(child)) {
            seenPaths.add(child);
            result.push({
              path: child,
              name: basename(child),
              folder: dirname(child),
              kind,
              size: stat.size,
              updatedAt: stat.mtime.toISOString(),
            });
          }
        }
      } catch {
        // Skip unreadable files
      }
    }
  }

  for (const root of roots[scope] ?? roots.all) {
    const path = root.slice(0, -1);
    try {
      if ((await checkedFile(path, publicRoot)).isDirectory()) {
        await walk(path);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  return result.sort((a, b) => a.path.localeCompare(b.path, "tr"));
}
