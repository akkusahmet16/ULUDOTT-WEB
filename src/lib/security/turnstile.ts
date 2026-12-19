import "server-only";
import { SubmissionError } from "../../modules/forms/domain/submission-error.ts";
export function getAllowedTurnstileHostnames(
  appUrl = process.env.APP_URL,
  extraHosts = process.env.TURNSTILE_ALLOWED_HOSTNAMES,
): Set<string> {
  const allowed = new Set<string>();
  if (appUrl) {
    try {
      const base = new URL(appUrl).hostname.toLowerCase().replace(/\.+$/, "");
      if (base) {
        allowed.add(base);
        const isIp = /^[0-9.]+$/.test(base) || base.includes(":");
        if (!isIp && !base.startsWith("sozluk.")) {
          allowed.add(`sozluk.${base}`);
        }
        if (base.startsWith("www.") && base.length > 4) {
          allowed.add(`sozluk.${base.slice(4)}`);
        }
      }
    } catch {
      // Malformed APP_URL yields no implicitly allowed hostname.
    }
  }
  if (extraHosts) {
    for (const raw of extraHosts.split(",")) {
      const host = raw.trim().toLowerCase().replace(/\.+$/, "");
      if (host) allowed.add(host);
    }
  }
  return allowed;
}

export function botConfiguration() {
  const mode = process.env.TURNSTILE_MODE?.trim();
  const isProd = process.env.NODE_ENV === "production";
  return {
    required: mode === "required" || (isProd && mode !== "disabled"),
    siteKey:
      mode === "required" ? (process.env.TURNSTILE_SITE_KEY ?? "") : "",
  };
}
export async function verifyBotToken(
  token: string | undefined,
  action: string,
): Promise<void> {
  const mode = process.env.TURNSTILE_MODE?.trim();
  const isProd = process.env.NODE_ENV === "production";
  if (mode !== "required") {
    if (isProd) {
      if (mode !== "disabled")
        throw new SubmissionError(503, "BOT_CONFIG_UNAVAILABLE");
      return;
    }
    if (mode && mode !== "disabled")
      throw new SubmissionError(503, "BOT_CONFIG_UNAVAILABLE");
    return;
  }
  try {
    if (
      !token ||
      token.length > 2048 ||
      !process.env.TURNSTILE_SECRET_KEY ||
      !process.env.APP_URL
    )
      throw Error();
    if (!/^[a-z_]{1,40}$/.test(action)) throw Error();
    const response = await fetch(
      "https://challenges.cloudflare.com/turnstile/v0/siteverify",
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          secret: process.env.TURNSTILE_SECRET_KEY,
          response: token,
        }),
        signal: AbortSignal.timeout(5000),
        cache: "no-store",
      },
    );
    if (!response.ok) throw Error();
    const result = await response.json();
    const allowedHostnames = getAllowedTurnstileHostnames();
    const resultHostname =
      typeof result.hostname === "string"
        ? result.hostname.toLowerCase().replace(/\.+$/, "")
        : "";
    if (
      result.success !== true ||
      result.action !== action ||
      !resultHostname ||
      !allowedHostnames.has(resultHostname)
    )
      throw Error();
  } catch {
    throw new SubmissionError(
      403,
      "BOT doğrulaması tamamlanamadı. Yeniden deneyin.",
    );
  }
}
