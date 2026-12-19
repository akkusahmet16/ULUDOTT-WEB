import "server-only";
import { revalidateTag } from "next/cache";
import { CACHE_TAGS } from "../../lib/cache/tags.ts";
import { z } from "zod";
import { resolveSession, SESSION_COOKIE } from "../../lib/auth/session.ts";
import { readCookie, verifyCsrf } from "../../lib/auth/csrf.ts";
import { save, list, preview, transition, remove, editorOptions } from "./service.ts";
import type { ContentType } from "./domain.ts";
const headers = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};
const json = (data: unknown, status = 200) =>
  Response.json(data, { status, headers });
async function body(request: Request) {
  const contentType = (request.headers.get("content-type") ?? "").toLowerCase();
  const mediaType = contentType.split(";")[0]?.trim() ?? "";
  if (mediaType !== "application/json") {
    throw Error("Geçersiz içerik türü");
  }
  const reader = request.body?.getReader();
  if (!reader) throw Error("Geçersiz istek");
  let size = 0,
    timedOut = false;
  const chunks: Uint8Array[] = [];
  const timer = setTimeout(() => {
    timedOut = true;
    void reader.cancel().catch(() => {});
  }, 10000);
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (timedOut) throw Error("İstek süresi aşıldı");
      if (done) break;
      size += value.byteLength;
      if (size > 128 * 1024) {
        await reader.cancel().catch(() => {});
        throw Error("İstek çok büyük");
      }
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } finally {
    clearTimeout(timer);
    reader.releaseLock();
  }
}
export function handler(type: ContentType) {
  return async (request: Request) => {
    try {
      if (request.method !== "GET") {
        try {
          verifyCsrf(request);
        } catch {
          return json({ error: "İstek doğrulanamadı" }, 403);
        }
      }
      const session = await resolveSession(
        readCookie(request, SESSION_COOKIE) ?? "",
      );
      if (!session) return json({ error: "Oturum geçersiz" }, 401);
      if (request.method === "GET") {
        const id = new URL(request.url).searchParams.get("preview");
        return json(
          id
            ? await preview(type, id, session.actor)
            : {
                items: await list(type, session.actor),
                options: await editorOptions(session.actor),
              },
        );
      }
      if (request.method !== "POST")
        return json({ error: "Yöntem desteklenmiyor" }, 405);
      const d = z
        .strictObject({
          action: z.enum([
            "save",
            "publish",
            "draft",
            "archive",
            "ended",
            "cancelled",
            "delete",
          ]),
          id: z.uuid().optional(),
          expectedRevision: z.int().positive().optional(),
          confirmed: z.literal(true).optional(),
          input: z.unknown().optional(),
        })
        .parse(await body(request));
      if (d.action === "delete") {
        if (!d.id || !d.expectedRevision || !d.confirmed) {
          throw Error("İşlem onayı ve sürüm gerekli");
        }
        await remove(type, d.id, session.actor, d.expectedRevision);
        revalidateTag(type === "event" ? CACHE_TAGS.events : CACHE_TAGS.announcements, { expire: 0 });
        return json({ success: true, id: d.id });
      }
      if (d.action === "save") {
        const result = await save(type, session.actor, d.input, d.id, d.expectedRevision);
        // Servis await'i transaction COMMIT'ini içerir; transaction içinde çağrılmaz.
        revalidateTag(type === "event" ? CACHE_TAGS.events : CACHE_TAGS.announcements, { expire: 0 });
        return json(result, d.id ? 200 : 201);
      }
      if (!d.id || !d.expectedRevision || !d.confirmed)
        throw Error("İşlem onayı ve sürüm gerekli");
      const result = await transition(
        type,
        d.id,
        session.actor,
        d.expectedRevision,
        d.action === "archive" ? "archived" : d.action,
      );
      revalidateTag(type === "event" ? CACHE_TAGS.events : CACHE_TAGS.announcements, { expire: 0 });
      return json(result);
    } catch (e) {
      const m = e instanceof Error ? e.message : "";
      if (m === "Yetki yok") return json({ error: m }, 403);
      if (m === "Sürüm çakışması")
        return json(
          {
            error:
              "Sürüm çakışması. Listeyi yenileyip değişiklikleri inceleyin.",
          },
          409,
        );
      if (m === "İstek çok büyük") return json({ error: m }, 413);
      const safe = [
        "Yayın için tarih ve konum gerekli",
        "Yayın için tarih gerekli",
        "Afiş yayımlanmalı",
        "CTA hedefi yayında değil",
        "Afiş hazır değil",
        "Etkinlik afişi tam 1080×1350 olmalı",
        "Slug kullanılıyor",
        "İçerik yok",
        "Form aynı etkinliğe bağlı olmalı",
        "Yayın penceresi bitti",
        "UluJam yılı başka etkinliğe bağlı",
      ];
      return json(
        {
          error: safe.includes(m)
            ? m
            : "İşlem tamamlanamadı. Alanları, zaman aralığını ve izinleri kontrol edin.",
        },
        400,
      );
    }
  };
}
