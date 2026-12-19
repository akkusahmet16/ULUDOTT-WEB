import { NextResponse } from "next/server";
import { z } from "zod";
import { enforceRateLimit } from "../../../../lib/security/rate-limit";
import { extractTrustedClientIp } from "../../../../modules/community/application/http-security";
import { SubmissionError } from "../../../../modules/forms/domain/submission-error";
import {
  recordPageView,
  recordEvent,
  sanitizeAnalyticsPath,
} from "../../../../modules/admin/application/analytics-service";

export const runtime = "nodejs";

const MAX_TRACK_BYTES = 8 * 1024;

const trackBodySchema = z.object({
  type: z.enum(["pageview", "event"]).optional(),
  path: z.string().trim().min(1).max(512).optional(),
  eventType: z.string().trim().min(1).max(64).optional(),
  eventName: z.string().trim().min(1).max(128).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  referer: z.string().trim().max(512).optional(),
  screenWidth: z.number().int().min(100).max(10000).optional(),
  durationSeconds: z.number().int().min(0).max(86400).optional(),
});

async function readBoundedTrackJson(request: Request): Promise<unknown> {
  const contentType = (request.headers.get("content-type") || "").toLowerCase();
  if (
    !contentType.startsWith("application/json") &&
    !contentType.startsWith("text/plain")
  ) {
    throw new SubmissionError(415, "Desteklenmeyen içerik türü");
  }
  const reader = request.body?.getReader();
  if (!reader) return {};
  let total = 0;
  let expired = false;
  const chunks: Uint8Array[] = [];
  const timer = setTimeout(() => {
    expired = true;
    void reader.cancel().catch(() => {});
  }, 5000);
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (expired) throw new SubmissionError(408, "İstek süresi aşıldı");
      if (done) break;
      total += value.byteLength;
      if (total > MAX_TRACK_BYTES) {
        await reader.cancel().catch(() => {});
        throw new SubmissionError(413, "İstek çok büyük");
      }
      chunks.push(value);
    }
    const text = Buffer.concat(chunks).toString("utf8");
    if (!text.trim()) return {};
    return JSON.parse(text) as unknown;
  } catch (err) {
    if (err instanceof SubmissionError) throw err;
    throw new SubmissionError(400, "Geçersiz JSON");
  } finally {
    clearTimeout(timer);
    reader.releaseLock();
  }
}

export async function POST(request: Request) {
  try {
    const ip = extractTrustedClientIp(request);
    await enforceRateLimit("analytics_track", ip, {
      limit: 120,
      windowSeconds: 60,
    });

    const rawBody = await readBoundedTrackJson(request);
    const parsed = trackBodySchema.safeParse(rawBody);
    if (!parsed.success) {
      return NextResponse.json({ ok: false, error: "invalidInput" }, { status: 400 });
    }
    const body = parsed.data;
    const userAgent = request.headers.get("user-agent") || undefined;
    const referer = body.referer || request.headers.get("referer") || undefined;

    if (body.type === "event" && body.eventType && body.eventName) {
      const safePath = sanitizeAnalyticsPath(body.path || "/");
      if (safePath) {
        await recordEvent({
          eventType: body.eventType,
          eventName: body.eventName,
          path: safePath,
          ip,
          userAgent,
          metadata: body.metadata,
        });
      }
    } else if (body.path) {
      const safePath = sanitizeAnalyticsPath(body.path);
      if (safePath) {
        await recordPageView({
          path: safePath,
          ip,
          userAgent,
          referer,
          screenWidth: body.screenWidth,
          durationSeconds: body.durationSeconds,
        });
      }
    }

    return NextResponse.json({ ok: true });
  } catch (err) {
    if (err instanceof SubmissionError) {
      return NextResponse.json(
        { ok: false, error: err.status === 429 ? "rateLimited" : "invalidRequest" },
        { status: err.status },
      );
    }
    return NextResponse.json({ ok: false, error: "serverError" }, { status: 500 });
  }
}
