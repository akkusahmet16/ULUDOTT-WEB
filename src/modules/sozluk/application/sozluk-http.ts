import "server-only";
import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { ZodError } from "zod";
import {
  resolveSozlukSession,
  SOZLUK_SESSION_COOKIE,
  type SozlukSessionAuthor,
} from "./sozluk-auth-service.ts";

export async function getSozlukAuthorFromCookies(opts?: {
  fresh?: boolean;
}): Promise<SozlukSessionAuthor | null> {
  const store = await cookies();
  const token = store.get(SOZLUK_SESSION_COOKIE)?.value;
  return resolveSozlukSession(token, { bypassCache: opts?.fresh });
}

const STATIC_ALLOWED_HOSTS = new Set([
  "sozluk.uludott.com.tr",
  "sozluk.localhost",
  "localhost",
  "127.0.0.1",
]);

const SUBDOMAIN_HOSTS = new Set(["sozluk.uludott.com.tr", "sozluk.localhost"]);

const PROD_LOOPBACK_HOSTS = new Set(["sozluk.localhost", "localhost", "127.0.0.1"]);

function parseAppUrl(): URL | null {
  const raw = process.env.APP_URL?.trim();
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function parseValidatedHostHeader(rawHost: string | null): {
  host: string;
  hostname: string;
  port: string;
} | null {
  if (!rawHost) return null;
  const trimmed = rawHost.trim().toLowerCase();
  if (!trimmed || /[\s/\\@?#]/.test(trimmed)) return null;
  const match = /^([a-z0-9.-]+)(?::([1-9][0-9]{0,4}))?$/.exec(trimmed);
  if (!match) return null;
  const hostname = match[1]!;
  const port = match[2] ?? "";
  if (port) {
    const portNum = Number.parseInt(port, 10);
    if (!Number.isFinite(portNum) || portNum < 1 || portNum > 65535) {
      return null;
    }
  }
  return {
    host: port ? `${hostname}:${port}` : hostname,
    hostname,
    port,
  };
}

function getAllowedHostnames(appUrl: URL | null): Set<string> {
  const allowed = new Set<string>(STATIC_ALLOWED_HOSTS);
  if (appUrl) {
    allowed.add(appUrl.hostname.toLowerCase());
  }
  return allowed;
}

export function isHttpsRequest(request: Request): boolean {
  const appUrl = parseAppUrl();
  if (process.env.NODE_ENV === "production") {
    return appUrl ? appUrl.protocol === "https:" : true;
  }
  try {
    return new URL(request.url).protocol === "https:";
  } catch {
    return appUrl ? appUrl.protocol === "https:" : false;
  }
}

export function resolveSozlukOrigin(request: Request): {
  origin: string;
  isSubdomain: boolean;
} {
  const appUrl = parseAppUrl();
  const isProd = process.env.NODE_ENV === "production";
  const allowedHosts = getAllowedHostnames(appUrl);
  const proto = isHttpsRequest(request) ? "https" : "http";

  const candidate = parseValidatedHostHeader(request.headers.get("host"));
  if (candidate && allowedHosts.has(candidate.hostname)) {
    const matchesAppUrlHost =
      appUrl !== null && candidate.hostname === appUrl.hostname.toLowerCase();
    const isProdDisallowedPort =
      isProd &&
      candidate.port !== "" &&
      !(matchesAppUrlHost && candidate.port === appUrl.port) &&
      !PROD_LOOPBACK_HOSTS.has(candidate.hostname);

    if (!isProdDisallowedPort) {
      const originProtocol =
        isProd && appUrl ? appUrl.protocol.replace(":", "") : proto;
      return {
        origin: `${originProtocol}://${candidate.host}`,
        isSubdomain: SUBDOMAIN_HOSTS.has(candidate.hostname),
      };
    }
  }

  if (appUrl) {
    return {
      origin: appUrl.origin,
      isSubdomain: SUBDOMAIN_HOSTS.has(appUrl.hostname.toLowerCase()),
    };
  }

  return {
    origin: isProd ? "https://sozluk.uludott.com.tr" : "http://localhost:3000",
    isSubdomain: isProd,
  };
}

function isAllowedOriginHeader(originHeader: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(originHeader);
  } catch {
    return false;
  }
  if (parsed.origin !== originHeader) return false;
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;

  const appUrl = parseAppUrl();
  if (appUrl && parsed.origin === appUrl.origin) return true;

  const isProd = process.env.NODE_ENV === "production";
  const hostname = parsed.hostname.toLowerCase();
  if (isProd) {
    if (parsed.protocol !== "https:") return false;
    return hostname === "sozluk.uludott.com.tr" && parsed.port === "";
  }

  return getAllowedHostnames(appUrl).has(hostname);
}

export function assertSozlukSameOrigin(request: Request): void {
  const fetchSite = request.headers.get("sec-fetch-site")?.trim().toLowerCase();
  if (fetchSite && fetchSite !== "same-origin") {
    throw new Error("SOZLUK_CSRF_REJECTED");
  }
  const origin = request.headers.get("origin")?.trim();
  if (!origin || !isAllowedOriginHeader(origin)) {
    throw new Error("SOZLUK_CSRF_REJECTED");
  }
}

export async function readSozlukJson(
  request: Request,
  maxBytes = 32 * 1024,
): Promise<unknown> {
  const contentType = request.headers.get("content-type")?.trim().toLowerCase() ?? "";
  if (!contentType.startsWith("application/json")) {
    throw new Error("SOZLUK_UNSUPPORTED_MEDIA_TYPE");
  }
  const reader = request.body?.getReader();
  if (!reader) {
    throw new Error("SOZLUK_INVALID_JSON");
  }

  let total = 0;
  let expired = false;
  const chunks: Uint8Array[] = [];
  const timer = setTimeout(() => {
    expired = true;
    void reader.cancel().catch(() => {});
  }, 10_000);

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (expired) {
        throw new Error("SOZLUK_REQUEST_TIMEOUT");
      }
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error("SOZLUK_PAYLOAD_TOO_LARGE");
      }
      chunks.push(value);
    }
    const text = Buffer.concat(chunks).toString("utf8");
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new Error("SOZLUK_INVALID_JSON");
    }
  } finally {
    clearTimeout(timer);
    reader.releaseLock();
  }
}

const SOZLUK_RATE_LIMIT_MAX_BUCKETS = 2000;
const sozlukRateBuckets = new Map<string, { count: number; resetAt: number }>();

export function enforceSozlukRateLimit(
  bucket: string,
  identity: string,
  limit: number,
  windowSeconds: number,
): void {
  const now = Date.now();
  const key = `${bucket}:${identity}`;
  const current = sozlukRateBuckets.get(key);
  if (current && current.resetAt > now) {
    if (current.count >= limit) {
      throw new Error("SOZLUK_RATE_LIMITED");
    }
    current.count += 1;
    return;
  }

  if (sozlukRateBuckets.size >= SOZLUK_RATE_LIMIT_MAX_BUCKETS) {
    for (const [k, v] of sozlukRateBuckets) {
      if (v.resetAt <= now) sozlukRateBuckets.delete(k);
    }
    if (sozlukRateBuckets.size >= SOZLUK_RATE_LIMIT_MAX_BUCKETS) {
      const oldest = sozlukRateBuckets.keys().next().value;
      if (oldest !== undefined) sozlukRateBuckets.delete(oldest);
    }
  }

  sozlukRateBuckets.set(key, {
    count: 1,
    resetAt: now + windowSeconds * 1000,
  });
}

export function clearSozlukRateLimits(): void {
  sozlukRateBuckets.clear();
}

const ERROR_STATUS_MAP: Record<string, { status: number; message: string }> = {
  SOZLUK_NICK_TAKEN: { status: 409, message: "Bu mahlas zaten alınmış." },
  SOZLUK_EMAIL_TAKEN: { status: 409, message: "Bu e-posta zaten kayıtlı." },
  SOZLUK_GOOGLE_LINK_CONFLICT: {
    status: 409,
    message: "Bu hesap farklı bir Google hesabına bağlı.",
  },
  SOZLUK_INVALID_CREDENTIALS: {
    status: 401,
    message: "Mahlas/e-posta veya parola hatalı.",
  },
  SOZLUK_ACCOUNT_BANNED: { status: 403, message: "Hesap askıya alınmış." },
  SOZLUK_AUTHOR_MUTED: { status: 403, message: "Hesap geçici olarak susturulmuş." },
  SOZLUK_INVALID_TITLE: { status: 400, message: "Geçersiz başlık." },
  SOZLUK_INVALID_ID: { status: 400, message: "Geçersiz kayıt kimliği." },
  SOZLUK_INVALID_JSON: { status: 400, message: "Geçersiz JSON gövdesi." },
  SOZLUK_UNSUPPORTED_MEDIA_TYPE: {
    status: 415,
    message: "İçerik tipi application/json olmalıdır.",
  },
  SOZLUK_PAYLOAD_TOO_LARGE: { status: 413, message: "İstek gövdesi çok büyük." },
  SOZLUK_REQUEST_TIMEOUT: { status: 408, message: "İstek süresi aşıldı." },
  SOZLUK_RATE_LIMITED: {
    status: 429,
    message: "Çok fazla istek. Lütfen biraz sonra tekrar deneyin.",
  },
  SOZLUK_TOPIC_LOCKED: { status: 403, message: "Bu başlık kilitli." },
  SOZLUK_TOPIC_NOT_FOUND: { status: 404, message: "Başlık bulunamadı." },
  SOZLUK_ENTRY_NOT_FOUND: { status: 404, message: "Entry bulunamadı." },
  SOZLUK_FORBIDDEN: { status: 403, message: "Bu işlem için yetkiniz yok." },
  SOZLUK_SELF_VOTE_FORBIDDEN: {
    status: 403,
    message: "Kendi entry'nize oy veremezsiniz.",
  },
  SOZLUK_CSRF_REJECTED: { status: 403, message: "İstek kaynağı doğrulanamadı." },
};

export function sozlukErrorResponse(error: unknown) {
  if (error instanceof ZodError) {
    return NextResponse.json(
      { error: error.issues[0]?.message ?? "Geçersiz girdi." },
      { status: 400 },
    );
  }
  if (error instanceof Error && error.message in ERROR_STATUS_MAP) {
    const mapped = ERROR_STATUS_MAP[error.message]!;
    return NextResponse.json({ error: mapped.message }, { status: mapped.status });
  }
  return NextResponse.json(
    { error: "İşlem sırasında bir hata oluştu." },
    { status: 500 },
  );
}
