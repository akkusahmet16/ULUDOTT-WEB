import "server-only";
import { z } from "zod";
import { readJson } from "../../../../../lib/http/read-json.ts";
import { enforceRateLimit } from "../../../../../lib/security/rate-limit.ts";
import {
  extractTrustedClientIp,
  isSameOriginRequest,
} from "../../../../../modules/community/application/http-security.ts";
import { requestCommunityGooglePass } from "../../../../../modules/wallet/application/google-service.ts";
import { SubmissionError } from "../../../../../modules/forms/domain/submission-error.ts";
import { walletHeaders } from "../../../../../modules/wallet/application/wallet-http.ts";

export const runtime = "nodejs";

const walletBodySchema = z.object({
  grantToken: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
});

export async function POST(request: Request) {
  if (!isSameOriginRequest(request)) {
    return Response.json(
      { error: "İstek doğrulanamadı" },
      { status: 403, headers: walletHeaders },
    );
  }

  try {
    const clientIp = extractTrustedClientIp(request);
    await enforceRateLimit("community_wallet", clientIp, {
      limit: 20,
      windowSeconds: 60,
    });

    let raw: unknown;
    try {
      raw = await readJson(request, 2048);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "";
      const status =
        msg === "İstek çok büyük"
          ? 413
          : msg === "İstek süresi aşıldı"
            ? 408
            : 400;
      return Response.json(
        { error: "Geçersiz veya eksik doğrulama anahtarı" },
        { status, headers: walletHeaders },
      );
    }

    const parsed = walletBodySchema.safeParse(raw);
    if (!parsed.success) {
      return Response.json(
        { error: "Geçersiz veya eksik doğrulama anahtarı" },
        { status: 400, headers: walletHeaders },
      );
    }

    const result = await requestCommunityGooglePass(parsed.data.grantToken);
    return Response.json(result, { headers: walletHeaders });
  } catch (e) {
    return Response.json(
      {
        error:
          e instanceof SubmissionError
            ? e.message
            : "Google Wallet isteği tamamlanamadı",
      },
      {
        status: e instanceof SubmissionError ? e.status : 503,
        headers: walletHeaders,
      },
    );
  }
}
