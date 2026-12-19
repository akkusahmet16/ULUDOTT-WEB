import "server-only";
import { NextResponse } from "next/server";
import { z } from "zod";
import { withTransaction } from "../../../lib/database/transaction.ts";
import {
  getSessionCookieName,
  getCsrfCookieName,
  getCookieOptions,
  resolveSession,
  renewSession,
  revokeSession,
} from "../../../lib/auth/session.ts";
import {
  issueCsrf,
  issueOrReuseCsrf,
  verifyCsrf,
  readCookie,
} from "../../../lib/auth/csrf.ts";
import { extractClientIp } from "../../../lib/security/client-ip.ts";
import { verifyBotToken } from "../../../lib/security/turnstile.ts";
import { loginRateAllowed } from "../infrastructure/admin-repository.ts";
import {
  authenticateAdmin,
  authenticatePanelPassword,
} from "./auth-service.ts";
const securityHeaders = {
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Robots-Tag": "noindex, nofollow",
  "X-Content-Type-Options": "nosniff",
};
const namedLoginSchema = z.strictObject({
  email: z.string().trim().email().max(254),
  password: z.string().min(1).max(1024),
  mfaCode: z.string().trim().min(6).max(64),
  turnstileToken: z.string().max(2048).optional(),
});
const panelLoginSchema = z.strictObject({
  password: z.string().min(1).max(1024),
  turnstileToken: z.string().max(2048).optional(),
});
const bodySchema = z.union([namedLoginSchema, panelLoginSchema]);
function response(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: securityHeaders });
}
async function readBody(request: Request) {
  if (
    !request.headers
      .get("content-type")
      ?.toLowerCase()
      .startsWith("application/json")
  )
    throw new Error("BODY");
  const reader = request.body?.getReader();
  if (!reader) throw new Error("BODY");
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 4096) {
        await reader.cancel().catch(() => {});
        throw new Error("BODY");
      }
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new Error("BODY");
  } finally {
    reader.releaseLock();
  }
}
export async function handleAdminRequest(
  action: "csrf" | "session" | "login" | "logout" | "renew",
  request: Request,
) {
  try {
    const sessionCookieName = getSessionCookieName();
    const csrfCookieName = getCsrfCookieName();
    const cookieOpts = getCookieOptions();
    const token = readCookie(request, sessionCookieName) ?? "";
    if (action === "csrf") {
      const existingCsrf = readCookie(request, csrfCookieName);
      const csrf = issueOrReuseCsrf(request, token || undefined);
      const r = response({ csrfToken: csrf });
      if (csrf !== existingCsrf) {
        r.cookies.set(csrfCookieName, csrf, { ...cookieOpts, maxAge: 3600 });
      }
      return r;
    }
    if (action === "session") {
      const session = await resolveSession(token);
      return session
        ? response({ actor: session.actor, expiresAt: session.expiresAt })
        : response({ error: "Oturum geçersiz" }, 401);
    }
    try {
      verifyCsrf(request);
    } catch {
      return response({ error: "İstek doğrulanamadı" }, 403);
    }
    if (action === "login") {
      const clientIp = extractClientIp(request);
      const allowed = await withTransaction((tx) =>
        loginRateAllowed(tx, clientIp),
      );
      if (!allowed)
        return response(
          { error: "Çok fazla deneme. Daha sonra tekrar deneyin." },
          429,
        );
      let data: ReturnType<typeof bodySchema.parse>;
      try {
        data = bodySchema.parse(await readBody(request));
      } catch {
        return response({ error: "Giriş alanlarını kontrol edin." }, 400);
      }
      try {
        if (process.env.TURNSTILE_MODE?.trim() === "required") {
          await verifyBotToken(data.turnstileToken, "admin_login");
        }
        let session;
        if ("email" in data) {
          session = await authenticateAdmin(
            data.email,
            data.password,
            data.mfaCode,
          );
        } else {
          if (process.env.ADMIN_ALLOW_PANEL_PASSWORD === "false") {
            return response(
              {
                error:
                  "Panel şifresi ile giriş devre dışı. Yönetici hesabı ve MFA kullanın.",
              },
              403,
            );
          }
          session = await authenticatePanelPassword(data.password, clientIp);
        }
        if (token) {
          const prior = await resolveSession(token);
          if (prior && prior.id !== session.id) {
            await revokeSession(prior.id);
          }
        }
        const nextCsrf = issueCsrf(session.token);
        const r = response({ ok: true });
        r.cookies.set(sessionCookieName, session.token, {
          ...cookieOpts,
          expires: session.expiresAt,
        });
        r.cookies.set(csrfCookieName, nextCsrf, {
          ...cookieOpts,
          maxAge: 3600,
        });
        return r;
      } catch (error) {
        if (
          error instanceof Error &&
          error.message === "Giriş bilgileri doğrulanamadı"
        )
          return response({ error: "Giriş bilgileri doğrulanamadı" }, 401);
        throw error;
      }
    }
    const session = await resolveSession(token);
    if (!session) return response({ error: "Oturum geçersiz" }, 401);
    if (action === "renew") {
      const next = await renewSession(token);
      const nextCsrf = issueCsrf(next.token);
      const r = response({ ok: true });
      r.cookies.set(sessionCookieName, next.token, {
        ...cookieOpts,
        expires: next.expiresAt,
      });
      r.cookies.set(csrfCookieName, nextCsrf, { ...cookieOpts, maxAge: 3600 });
      return r;
    }
    await revokeSession(session.id);
    const r = response({ ok: true });
    r.cookies.set(sessionCookieName, "", { ...cookieOpts, maxAge: 0 });
    r.cookies.set(csrfCookieName, "", { ...cookieOpts, maxAge: 0 });
    return r;
  } catch {
    return response({ error: "İşlem şu anda tamamlanamadı." }, 503);
  }
}
