import "server-only";
import { z } from "zod";
import { readJson } from "../../../../lib/http/read-json.ts";
import { enforceRateLimit } from "../../../../lib/security/rate-limit.ts";
import { verifyBotToken } from "../../../../lib/security/turnstile.ts";
import { verifyAndGrantMemberCard } from "../../../../modules/community/application/community-service.ts";
import {
  extractTrustedClientIp,
  isSameOriginRequest,
} from "../../../../modules/community/application/http-security.ts";
import { SubmissionError } from "../../../../modules/forms/domain/submission-error.ts";
import { walletHeaders } from "../../../../modules/wallet/application/wallet-http.ts";

export const runtime = "nodejs";

const verifyBodySchema = z.object({
  fullName: z.string().trim().min(2).max(100),
  email: z.string().trim().email().max(120),
  turnstileToken: z.string().max(2048).optional(),
});

export async function POST(request: Request) {
  if (process.env.COMMUNITY_VERIFY_MODE?.trim() === "sks_only") {
    return Response.json(
      { ok: false, error: "sksRequired" },
      { status: 403, headers: walletHeaders },
    );
  }
  if (!isSameOriginRequest(request)) {
    return Response.json(
      { ok: false, error: "forbiddenOrigin" },
      { status: 403, headers: walletHeaders },
    );
  }

  try {
    const clientIp = extractTrustedClientIp(request);
    await enforceRateLimit("community_verify", clientIp, {
      limit: 15,
      windowSeconds: 60,
    });

    let rawBody: unknown;
    try {
      rawBody = await readJson(request, 2048);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "";
      const status =
        msg === "İstek çok büyük"
          ? 413
          : msg === "İstek süresi aşıldı"
            ? 408
            : 400;
      return Response.json(
        { ok: false, error: "invalidInput" },
        { status, headers: walletHeaders },
      );
    }

    const parsed = verifyBodySchema.safeParse(rawBody);
    if (!parsed.success) {
      return Response.json(
        { ok: false, error: "invalidInput" },
        { status: 400, headers: walletHeaders },
      );
    }

    if (process.env.TURNSTILE_MODE?.trim() === "required") {
      await verifyBotToken(parsed.data.turnstileToken, "community_verify");
    }

    const result = await verifyAndGrantMemberCard({
      fullName: parsed.data.fullName,
      email: parsed.data.email,
    });
    if (!result.success) {
      return Response.json(
        { ok: false, error: "notFound" },
        { status: 404, headers: walletHeaders },
      );
    }

    return Response.json(
      {
        ok: true,
        grantToken: result.grantToken,
      },
      { headers: walletHeaders },
    );
  } catch (err) {
    if (err instanceof SubmissionError) {
      return Response.json(
        { ok: false, error: err.status === 429 ? "rateLimited" : "serverError" },
        { status: err.status, headers: walletHeaders },
      );
    }
    return Response.json(
      { ok: false, error: "serverError" },
      { status: 500, headers: walletHeaders },
    );
  }
}
