import "server-only";
import { loadServerConfig } from "../../../lib/config/server.ts";

export function isSameOriginRequest(request: Request): boolean {
  if (request.headers.get("sec-fetch-site") === "cross-site") return false;
  const origin = request.headers.get("origin");
  if (!origin) return false;
  let config: ReturnType<typeof loadServerConfig>;
  try {
    config = loadServerConfig();
  } catch {
    return false;
  }
  const configured = new URL(config.appUrl);
  if (origin === configured.origin) return true;
  if (config.environment !== "development" || configured.protocol !== "http:") {
    return false;
  }
  try {
    const supplied = new URL(origin);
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

export function extractTrustedClientIp(request: Request): string {
  const realIp = request.headers.get("x-real-ip")?.trim();
  const cfIp = request.headers.get("cf-connecting-ip")?.trim();
  const forwarded = request.headers.get("x-forwarded-for");
  // Prefer proxy-overwritten single-value headers; fall back to the last hop of X-Forwarded-For
  // (appended by the nearest trusted reverse proxy) rather than the spoofable leftmost value.
  const candidate =
    cfIp ||
    realIp ||
    (forwarded
      ? forwarded
          .split(",")
          .map((part) => part.trim())
          .filter(Boolean)
          .at(-1)
      : undefined) ||
    "unknown";
  return /^[a-fA-F0-9:.]{3,64}$/.test(candidate) ? candidate : "unknown";
}
