import {
  adminActor,
  formError,
  privateHeaders,
} from "../../../../modules/forms/application/admin-http";
import { requirePermission } from "../../../../modules/admin/domain/permissions";
import {
  listSiteAssets,
  uploadSiteAsset,
  deleteSiteAsset,
} from "../../../../modules/media/application/site-assets";
import {
  SITE_ASSET_SCOPES,
  type SiteAssetScope,
} from "../../../../modules/media/domain/site-asset";

export const runtime = "nodejs";

const MAX_MULTIPART_BYTES = 105 * 1024 * 1024; // 100 MiB file + multipart overhead
const MAX_DELETE_BODY_BYTES = 4 * 1024;

const SAFE_UPLOAD_ERRORS = new Set([
  "Geçersiz medya kapsamı",
  "Dosya zorunludur",
  "Dosya boyutu en fazla 100 MiB olabilir",
  "PDF boyutu en fazla 100 MiB olabilir",
  "Video boyutu en fazla 100 MiB olabilir",
  "Görsel boyutu en fazla 15 MiB olabilir",
  "SVG dosyaları güvenlik nedeniyle yüklenemez",
  "Geçersiz veya desteklenmeyen video dosyası",
  "Geçersiz veya bozuk görsel dosyası",
  "Çok kareli veya animasyonlu görseller kabul edilmez",
  "Yalnızca JPEG, PNG, WebP, AVIF ve GIF formatları kabul edilir",
  "Görsel çözünürlüğü çok yüksek (en fazla 25 megapiksel)",
]);

const SAFE_DELETE_ERRORS = new Set([
  "Geçersiz dosya yolu",
  "Sadece uploads ve community klasörlerindeki medya dosyaları silinebilir",
  "İzin verilmeyen dosya yolu",
  "Sembolik bağlantılar silinemez",
  "Klasörler doğrudan silinemez, yalnızca dosyalar silinebilir",
  "Yalnızca medya ve belge dosyaları silinebilir",
]);

function isGamesPath(targetPath: string): boolean {
  return (
    targetPath.startsWith("/uploads/games/") ||
    targetPath.startsWith("/community/06-oyunlar/")
  );
}

async function readSmallJson(request: Request): Promise<Record<string, unknown> | null> {
  const reader = request.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_DELETE_BODY_BYTES) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
    const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
}

export async function GET(request: Request) {
  try {
    const actor = await adminActor(request);
    const rawScope = new URL(request.url).searchParams.get("scope");
    const scope: SiteAssetScope =
      rawScope && (SITE_ASSET_SCOPES as readonly string[]).includes(rawScope)
        ? (rawScope as SiteAssetScope)
        : "all";

    requirePermission(
      actor,
      scope === "games" ? "games.edit" : "content.write",
    );
    return Response.json(
      { items: await listSiteAssets(scope) },
      { headers: privateHeaders },
    );
  } catch (error) {
    return formError(error);
  }
}

export async function POST(request: Request) {
  try {
    const actor = await adminActor(request);
    const contentLengthHeader = request.headers.get("content-length");
    if (contentLengthHeader) {
      const contentLength = Number.parseInt(contentLengthHeader, 10);
      if (Number.isFinite(contentLength) && contentLength > MAX_MULTIPART_BYTES) {
        return Response.json(
          { error: "Dosya boyutu sınırı aşıldı (en fazla 100 MiB)" },
          { status: 413, headers: privateHeaders },
        );
      }
    }

    const formData = await request.formData();
    const rawScope = formData.get("scope");
    const scope: SiteAssetScope =
      rawScope &&
      (SITE_ASSET_SCOPES as readonly string[]).includes(String(rawScope))
        ? (String(rawScope) as SiteAssetScope)
        : "general";

    requirePermission(
      actor,
      scope === "games" ? "games.edit" : "content.write",
    );
    const file = formData.get("file");
    if (!(file instanceof File)) {
      return Response.json(
        { error: "Dosya zorunludur" },
        { status: 400, headers: privateHeaders },
      );
    }
    if (file.size <= 0 || file.size > 100 * 1024 * 1024) {
      return Response.json(
        { error: "Dosya boyutu sınırı aşıldı (en fazla 100 MiB)" },
        { status: file.size <= 0 ? 400 : 413, headers: privateHeaders },
      );
    }
    const item = await uploadSiteAsset(scope, file);
    return Response.json({ item }, { status: 201, headers: privateHeaders });
  } catch (error) {
    if (error instanceof Error) {
      if (error.message.includes("Failed to parse body as FormData")) {
        return Response.json(
          {
            error:
              "Dosya yükleme akışı tamamlanamadı. Dosya boyutu sunucu sınırını aşmış olabilir.",
          },
          { status: 413, headers: privateHeaders },
        );
      }
      if (error.message === "Yetki yok") {
        return Response.json(
          { error: error.message },
          { status: 403, headers: privateHeaders },
        );
      }
      if (error.message === "Oturum geçersiz") {
        return Response.json(
          { error: error.message },
          { status: 401, headers: privateHeaders },
        );
      }
      if (error.message.startsWith("CSRF")) {
        return Response.json(
          { error: "İstek doğrulanamadı" },
          { status: 403, headers: privateHeaders },
        );
      }
      if (SAFE_UPLOAD_ERRORS.has(error.message)) {
        return Response.json(
          { error: error.message },
          { status: 400, headers: privateHeaders },
        );
      }
      return Response.json(
        { error: "Dosya yüklenemedi" },
        { status: 500, headers: privateHeaders },
      );
    }
    return formError(error);
  }
}

export async function DELETE(request: Request) {
  try {
    const actor = await adminActor(request);

    let targetPath = "";
    const url = new URL(request.url);
    const rawScope = url.searchParams.get("scope");
    if (url.searchParams.has("path")) {
      targetPath = url.searchParams.get("path") || "";
    } else {
      const body = await readSmallJson(request);
      targetPath = typeof body?.path === "string" ? body.path : "";
    }

    if (!targetPath) {
      requirePermission(
        actor,
        rawScope === "games" ? "games.edit" : "content.write",
      );
      return Response.json(
        { error: "Silinecek dosya yolu belirtilmedi" },
        { status: 400, headers: privateHeaders },
      );
    }

    const requiresGamesEdit = rawScope === "games" || isGamesPath(targetPath);
    requirePermission(actor, requiresGamesEdit ? "games.edit" : "content.write");

    const result = await deleteSiteAsset(targetPath);
    return Response.json(
      { ok: true, deletedPath: result.path },
      { headers: privateHeaders },
    );
  } catch (error) {
    if (error instanceof Error) {
      if (error.message === "Yetki yok") {
        return Response.json(
          { error: error.message },
          { status: 403, headers: privateHeaders },
        );
      }
      if (error.message === "Oturum geçersiz") {
        return Response.json(
          { error: error.message },
          { status: 401, headers: privateHeaders },
        );
      }
      if (error.message.startsWith("CSRF")) {
        return Response.json(
          { error: "İstek doğrulanamadı" },
          { status: 403, headers: privateHeaders },
        );
      }
      if (error.message === "Dosya bulunamadı") {
        return Response.json(
          { error: error.message },
          { status: 404, headers: privateHeaders },
        );
      }
      if (SAFE_DELETE_ERRORS.has(error.message)) {
        return Response.json(
          { error: error.message },
          { status: 400, headers: privateHeaders },
        );
      }
      return Response.json(
        { error: "Dosya silinemedi" },
        { status: 500, headers: privateHeaders },
      );
    }
    return formError(error);
  }
}
