import "server-only";
import { z } from "zod";
import { readJson } from "../../../../lib/http/read-json.ts";
import { enforceRateLimit } from "../../../../lib/security/rate-limit.ts";
import { verifyAndGrantMemberCardViaSks } from "../../../../modules/community/application/community-service.ts";
import {
  extractTrustedClientIp,
  isSameOriginRequest,
} from "../../../../modules/community/application/http-security.ts";
import { SubmissionError } from "../../../../modules/forms/domain/submission-error.ts";
import { walletHeaders } from "../../../../modules/wallet/application/wallet-http.ts";

export const runtime = "nodejs";

const verifySksBodySchema = z.object({
  studentNumber: z.string().trim().min(4).max(30),
  password: z.string().min(1).max(120),
});

export async function POST(request: Request) {
  if (!isSameOriginRequest(request)) {
    return Response.json(
      { ok: false, error: "forbiddenOrigin" },
      { status: 403, headers: walletHeaders },
    );
  }

  try {
    const clientIp = extractTrustedClientIp(request);
    await enforceRateLimit("community_verify_sks", clientIp, {
      limit: 10,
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

    const parsed = verifySksBodySchema.safeParse(rawBody);
    if (!parsed.success) {
      return Response.json(
        { ok: false, error: "invalidInput" },
        { status: 400, headers: walletHeaders },
      );
    }

    const result = await verifyAndGrantMemberCardViaSks(parsed.data);
    if (!result.success) {
      if (result.error === "INVALID_CREDENTIALS") {
        return Response.json(
          { ok: false, error: "invalidCredentials" },
          { status: 401, headers: walletHeaders },
        );
      }
      if (result.error === "NOT_MEMBER") {
        return Response.json(
          { ok: false, error: "notMember" },
          { status: 403, headers: walletHeaders },
        );
      }
      return Response.json(
        { ok: false, error: "sksUnavailable" },
        { status: 503, headers: walletHeaders },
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
