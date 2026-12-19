import "server-only";
import { createHmac } from "node:crypto";
import { authKey } from "../config/auth.ts";
import { loadServerConfig } from "../config/server.ts";
import { equal, randomToken, tokenHash } from "./crypto.ts";
import {
  getCsrfCookieName,
  getSessionCookieName,
  safeInitialCookiePolicy,
} from "./session.ts";
export const CSRF_COOKIE = safeInitialCookiePolicy().csrfName;
export { getCsrfCookieName };
const CSRF_TTL_SECONDS = 3600;
const CSRF_REUSE_MIN_REMAINING_SECONDS = 60;
function sign(body: string) {
  return createHmac("sha256", authKey())
    .update(`csrf:v1:${body}`)
    .digest("base64url");
}
export function readCookie(request: Request, name: string) {
  const found = (request.headers.get("cookie") ?? "")
    .split(";")
    .map((s) => s.trim())
    .find((s) => s.startsWith(`${name}=`));
  return found?.slice(name.length + 1);
}
export function issueCsrf(session?: string): string {
  const body = `${randomToken()}.${Math.floor(Date.now() / 1000) + CSRF_TTL_SECONDS}.${tokenHash(session || "anonymous")}`;
  return `${body}.${sign(body)}`;
}
function isReusableCsrfToken(token: string, session?: string): boolean {
  if (!token || token.length > 200) return false;
  const [nonce, expires, binding, mac, ...rest] = token.split(".");
  if (!nonce || !expires || !binding || !mac || rest.length) return false;
  if (!/^\d{10}$/.test(expires)) return false;
  const nowSec = Date.now() / 1000;
  const expSec = Number(expires);
  if (
    expSec <= nowSec + CSRF_REUSE_MIN_REMAINING_SECONDS ||
    expSec > nowSec + CSRF_TTL_SECONDS + 1
  )
    return false;
  const body = `${nonce}.${expires}.${binding}`;
  return (
    equal(mac, sign(body)) && equal(binding, tokenHash(session || "anonymous"))
  );
}
export function issueOrReuseCsrf(
  request: Request,
  session?: string,
  options?: { forceRotate?: boolean },
): string {
  if (!options?.forceRotate) {
    const existing = readCookie(request, getCsrfCookieName()) ?? "";
    if (isReusableCsrfToken(existing, session)) return existing;
  }
  return issueCsrf(session);
}
function allowedOrigin(origin: string | null): boolean {
  const config = loadServerConfig();
  const configured = new URL(config.appUrl);
  if (origin === configured.origin) return true;
  if (config.environment !== "development" || configured.protocol !== "http:")
    return false;
  try {
    const supplied = new URL(origin ?? "");
    const loopback = new Set(["localhost", "127.0.0.1"]);
    return (
      supplied.origin === origin &&
      supplied.protocol === configured.protocol &&
      supplied.port === configured.port &&
      loopback.has(configured.hostname) &&
      loopback.has(supplied.hostname)
    );
  } catch {
    return false;
  }
}
export function verifyCsrf(request: Request): void {
  const supplied = request.headers.get("x-csrf-token") ?? "",
    stored = readCookie(request, getCsrfCookieName()) ?? "";
  const [nonce, expires, binding, mac, ...rest] = supplied.split(".");
  if (
    !allowedOrigin(request.headers.get("origin")) ||
    request.headers.get("sec-fetch-site") === "cross-site" ||
    supplied.length > 200 ||
    !equal(supplied, stored) ||
    !nonce ||
    !expires ||
    !binding ||
    !mac ||
    rest.length
  )
    throw new Error("CSRF doğrulaması başarısız");
  const body = `${nonce}.${expires}.${binding}`;
  if (
    !/^\d{10}$/.test(expires) ||
    Number(expires) <= Date.now() / 1000 ||
    Number(expires) > Date.now() / 1000 + CSRF_TTL_SECONDS + 1 ||
    !equal(mac, sign(body)) ||
    !equal(
      binding,
      tokenHash(readCookie(request, getSessionCookieName()) || "anonymous"),
    )
  )
    throw new Error("CSRF doğrulaması başarısız");
}
