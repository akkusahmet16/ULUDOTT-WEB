import "server-only";
import { AnswerValidationError } from "../domain/answer-errors.ts";
import { z } from "zod";
import { enforceRateLimit } from "../../../lib/security/rate-limit.ts";
import { verifyBotToken } from "../../../lib/security/turnstile.ts";
import { verifyCsrf } from "../../../lib/auth/csrf.ts";
import { readJson } from "../../../lib/http/read-json.ts";
import { extractTrustedClientIp } from "../../community/application/http-security.ts";
import { SubmissionError } from "../domain/submission-error.ts";
import { submitForm } from "./submit-form.ts";
import { MAX_FORM_FILE_BYTES } from "./file-policy.ts";
import { getReceipt } from "./receipt-service.ts";

const MAX_PAYLOAD_BYTES = 128 * 1024;
const MULTIPART_TIMEOUT_MS = 15000;

export const publicPrivateHeaders = {
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Robots-Tag": "noindex, nofollow",
  "X-Content-Type-Options": "nosniff",
};
async function rate(req: Request, scope: string, target?: string) {
  const clientIp = extractTrustedClientIp(req);
  await enforceRateLimit(scope, clientIp, { limit: 30, windowSeconds: 60 });
  if (target) {
    await enforceRateLimit(scope, `${clientIp}:${target}`, {
      limit: 15,
      windowSeconds: 60,
    });
  }
}
export async function publicSubmit(req: Request, slug: string) {
  try {
    verifyCsrf(req);
    await rate(req, "public_form_submit", slug);
    const files = new Map<string, File>();
    let raw: unknown;
    const contentType = (req.headers.get("content-type") ?? "").toLowerCase();
    if (contentType.startsWith("multipart/form-data")) {
      const reader = req.body?.getReader();
      if (!reader) throw new SubmissionError(400, "Dosya isteği geçersiz");
      const chunks: Uint8Array[] = [];
      let size = 0;
      let expired = false;
      const timer = setTimeout(() => {
        expired = true;
        void reader.cancel().catch(() => {});
      }, MULTIPART_TIMEOUT_MS);
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (expired) throw new SubmissionError(408, "İstek süresi aşıldı");
          if (done) break;
          size += value.byteLength;
          if (size > 3 * MAX_FORM_FILE_BYTES + MAX_PAYLOAD_BYTES) {
            await reader.cancel().catch(() => {});
            throw new SubmissionError(413, "Toplam dosya boyutu sınırı aşıldı");
          }
          chunks.push(value);
        }
      } finally {
        clearTimeout(timer);
        reader.releaseLock();
      }
      const body = await new Request(req.url, {
        method: "POST",
        headers: { "content-type": req.headers.get("content-type")! },
        body: Buffer.concat(chunks),
      }).formData();
      const rawPayload = body.get("payload");
      if (
        typeof rawPayload !== "string" ||
        Buffer.byteLength(rawPayload, "utf8") > MAX_PAYLOAD_BYTES
      ) {
        throw new SubmissionError(413, "Başvuru verisi çok büyük");
      }
      raw = JSON.parse(rawPayload);
      for (const [name, value] of body) {
        if (name === "payload") continue;
        if (!name.startsWith("file:") || !(value instanceof File) || files.has(name.slice(5)))
          throw new SubmissionError(400, "Dosya alanları geçersiz");
        files.set(name.slice(5), value);
      }
    } else raw = await readJson(req, MAX_PAYLOAD_BYTES);
    const d = z
      .strictObject({
        answers: z.unknown(),
        versionId: z.uuid(),
        idempotencyKey: z.string(),
        website: z.string().max(512).default(""),
        botToken: z.string().max(2048).optional(),
      })
      .parse(raw);
    if (d.website) throw new SubmissionError(400, "İstek doğrulanamadı");
    await verifyBotToken(d.botToken, "form_submit");
    const receipt = await submitForm(slug, d.answers, d.idempotencyKey, {
      versionId: d.versionId, files,
    });
    return Response.json(receipt, {
      status: 201,
      headers: publicPrivateHeaders,
    });
  } catch (e) {
    return error(e);
  }
}
export async function receiptRequest(req: Request) {
  try {
    verifyCsrf(req);
    await rate(req, "public_receipt");
    const { token } = z
      .strictObject({ token: z.string().max(100) })
      .parse(await readJson(req));
    return Response.json(await getReceipt(token), {
      headers: publicPrivateHeaders,
    });
  } catch (e) {
    return error(e);
  }
}
function error(e: unknown) {
  const status =
    e instanceof SubmissionError
      ? e.status
      : e instanceof Error && e.message.startsWith("CSRF")
        ? 403
        : 400;
  return Response.json(
    {
      ...(e instanceof AnswerValidationError
        ? { fieldErrors: e.fieldErrors }
        : {}),
      error:
        e instanceof AnswerValidationError
          ? e.message
          : e instanceof SubmissionError
            ? e.message
            : status === 403
              ? "İstek doğrulanamadı"
              : "Yanıtları, zorunlu alanları ve form kurallarını kontrol edin.",
    },
    { status, headers: publicPrivateHeaders },
  );
}
