import "server-only";
import { createHmac, timingSafeEqual } from "node:crypto";
import { randomToken, tokenHash } from "../../../lib/auth/crypto.ts";
import { authKey } from "../../../lib/config/auth.ts";
import { getSozlukDatabase } from "../../../lib/database/client.ts";
import { withSozlukTransaction as withTransaction } from "../../../lib/database/transaction.ts";
import { normalizeSozlukNick } from "../domain/slug.ts";
import {
  googleOnboardingSchema,
  type GoogleOnboardingInput,
} from "../domain/validation.ts";
import {
  findActiveAuthorSession,
  findAuthorByEmail,
  findAuthorByGoogleSub,
  findAuthorByNick,
  insertAuthor,
  insertAuthorSession,
  linkAuthorGoogleSub,
  revokeAuthorSessionByTokenHash,
} from "../infrastructure/sozluk-repository.ts";

export const SOZLUK_SESSION_COOKIE = "ulusozluk_session";
export const SOZLUK_OAUTH_STATE_COOKIE = "ulusozluk_oauth_state";
export const SOZLUK_ONBOARDING_COOKIE = "ulusozluk_google_onboarding";

const SESSION_TTL_MS = 14 * 24 * 60 * 60_000;
const ONBOARDING_TTL_MS = 15 * 60_000;

export function sozlukCookieOptions(isHttps: boolean, maxAgeSeconds?: number) {
  return {
    httpOnly: true,
    secure: isHttps,
    sameSite: "lax" as const,
    path: "/",
    maxAge: maxAgeSeconds ?? Math.floor(SESSION_TTL_MS / 1000),
  };
}

export function sozlukClearCookieOptions(isHttps: boolean) {
  return {
    httpOnly: true,
    secure: isHttps,
    sameSite: "lax" as const,
    path: "/",
    maxAge: 0,
  };
}

export interface SozlukSessionAuthor {
  readonly id: string;
  readonly nick: string;
  readonly rank: string;
  readonly status: string;
  readonly bio: string;
}

export interface GoogleOnboardingClaims {
  readonly sub: string;
  readonly email: string;
  readonly exp: number;
}

function signPayload(payloadB64: string): string {
  return createHmac("sha256", authKey())
    .update(`sozluk-google:${payloadB64}`)
    .digest("base64url");
}

export function createGoogleOnboardingToken(sub: string, email: string): string {
  const claims: GoogleOnboardingClaims = {
    sub,
    email: email.trim().toLowerCase(),
    exp: Date.now() + ONBOARDING_TTL_MS,
  };
  const payloadB64 = Buffer.from(JSON.stringify(claims), "utf8").toString(
    "base64url",
  );
  return `${payloadB64}.${signPayload(payloadB64)}`;
}

export function verifyGoogleOnboardingToken(
  token: string | undefined,
): GoogleOnboardingClaims | null {
  if (!token) return null;
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [payloadB64, sig] = parts;
  if (!payloadB64 || !sig) return null;
  const expected = signPayload(payloadB64);
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  try {
    const parsed = JSON.parse(
      Buffer.from(payloadB64, "base64url").toString("utf8"),
    ) as unknown;
    if (!parsed || typeof parsed !== "object") return null;
    const claims = parsed as Partial<GoogleOnboardingClaims>;
    if (
      typeof claims.sub !== "string" ||
      claims.sub.length === 0 ||
      typeof claims.email !== "string" ||
      claims.email.length === 0 ||
      typeof claims.exp !== "number" ||
      !Number.isFinite(claims.exp) ||
      claims.exp <= Date.now()
    ) {
      return null;
    }
    return {
      sub: claims.sub,
      email: claims.email,
      exp: claims.exp,
    };
  } catch {
    return null;
  }
}

export async function authenticateWithGoogleProfile(profile: {
  sub: string;
  email: string;
}): Promise<
  | { readonly kind: "signed_in"; readonly token: string; readonly author: SozlukSessionAuthor }
  | { readonly kind: "needs_onboarding" }
> {
  const normalizedEmail = profile.email.trim().toLowerCase();

  return withTransaction(async (tx) => {
    let author = await findAuthorByGoogleSub(tx, profile.sub);
    if (!author) {
      const byEmail = await findAuthorByEmail(tx, normalizedEmail);
      if (byEmail) {
        if (byEmail.status === "banned") {
          throw new Error("SOZLUK_ACCOUNT_BANNED");
        }
        if (byEmail.googleSub && byEmail.googleSub !== profile.sub) {
          throw new Error("SOZLUK_GOOGLE_LINK_CONFLICT");
        }
        if (!byEmail.googleSub) {
          const linked = await linkAuthorGoogleSub(tx, byEmail.id, profile.sub);
          if (!linked) {
            throw new Error("SOZLUK_GOOGLE_LINK_CONFLICT");
          }
        }
        author = { ...byEmail, googleSub: profile.sub };
      }
    }

    if (!author) {
      return { kind: "needs_onboarding" as const };
    }
    if (author.status === "banned") {
      throw new Error("SOZLUK_ACCOUNT_BANNED");
    }

    const token = randomToken();
    await insertAuthorSession(tx, {
      authorId: author.id,
      tokenHash: tokenHash(token),
      expiresAt: new Date(Date.now() + SESSION_TTL_MS),
    });

    return {
      kind: "signed_in" as const,
      token,
      author: {
        id: author.id,
        nick: author.nick,
        rank: author.rank,
        status: author.status,
        bio: author.bio,
      },
    };
  });
}

export async function completeGoogleOnboarding(
  claims: GoogleOnboardingClaims,
  raw: GoogleOnboardingInput,
) {
  const input = googleOnboardingSchema.parse(raw);
  const normalizedNick = normalizeSozlukNick(input.nick);
  const normalizedEmail = claims.email.trim().toLowerCase();

  return withTransaction(async (tx) => {
    const existingNick = await findAuthorByNick(tx, normalizedNick);
    if (existingNick) {
      throw new Error("SOZLUK_NICK_TAKEN");
    }
    const existingEmail = await findAuthorByEmail(tx, normalizedEmail);
    if (existingEmail) {
      throw new Error("SOZLUK_EMAIL_TAKEN");
    }

    const author = await insertAuthor(tx, {
      nick: input.nick.trim(),
      normalizedNick,
      email: normalizedEmail,
      googleSub: claims.sub,
      passwordHash: null,
      bio: input.bio ?? "",
      rank: "caylak",
    });

    const token = randomToken();
    await insertAuthorSession(tx, {
      authorId: author.id,
      tokenHash: tokenHash(token),
      expiresAt: new Date(Date.now() + SESSION_TTL_MS),
    });

    return {
      token,
      author: {
        id: author.id,
        nick: author.nick,
        rank: author.rank,
        status: author.status,
        bio: author.bio,
      } satisfies SozlukSessionAuthor,
    };
  });
}

const SESSION_CACHE_TTL_MS = 10_000;
const SESSION_CACHE_MAX = 500;
const sessionCache = new Map<
  string,
  { author: SozlukSessionAuthor; expiresAt: number }
>();

function pruneAndSetSessionCache(
  hash: string,
  entry: { author: SozlukSessionAuthor; expiresAt: number },
  now: number,
) {
  sessionCache.delete(hash);
  if (sessionCache.size >= SESSION_CACHE_MAX) {
    for (const [key, value] of sessionCache) {
      if (value.expiresAt <= now) {
        sessionCache.delete(key);
      }
    }
  }
  while (sessionCache.size >= SESSION_CACHE_MAX) {
    const oldestKey = sessionCache.keys().next().value;
    if (oldestKey === undefined) break;
    sessionCache.delete(oldestKey);
  }
  sessionCache.set(hash, entry);
}

export function invalidateSozlukSessionCacheByTokenHash(hash: string) {
  sessionCache.delete(hash);
}

export function invalidateSozlukSessionCacheByAuthor(authorId: string) {
  for (const [key, value] of sessionCache) {
    if (value.author.id === authorId) {
      sessionCache.delete(key);
    }
  }
}

export function clearSozlukSessionCache() {
  sessionCache.clear();
}

export async function resolveSozlukSession(
  token: string | undefined,
  opts?: { bypassCache?: boolean },
): Promise<SozlukSessionAuthor | null> {
  if (!token || !/^[A-Za-z0-9_-]{32,64}$/.test(token)) {
    return null;
  }
  const hash = tokenHash(token);
  const now = Date.now();
  if (!opts?.bypassCache) {
    const cached = sessionCache.get(hash);
    if (cached) {
      if (cached.expiresAt > now) {
        // Refresh LRU recency.
        sessionCache.delete(hash);
        sessionCache.set(hash, cached);
        return cached.author;
      }
      sessionCache.delete(hash);
    }
  }

  const db = getSozlukDatabase();
  const row = await findActiveAuthorSession(db, hash);
  if (!row) {
    sessionCache.delete(hash);
    return null;
  }
  if (row.session.expiresAt.getTime() <= now) {
    sessionCache.delete(hash);
    return null;
  }
  if (row.author.status === "banned") {
    invalidateSozlukSessionCacheByAuthor(row.author.id);
    return null;
  }

  const author: SozlukSessionAuthor = {
    id: row.author.id,
    nick: row.author.nick,
    rank: row.author.rank,
    status: row.author.status,
    bio: row.author.bio,
  };
  pruneAndSetSessionCache(
    hash,
    {
      author,
      expiresAt: Math.min(now + SESSION_CACHE_TTL_MS, row.session.expiresAt.getTime()),
    },
    now,
  );
  return author;
}

export async function logoutSozlukSession(token: string | undefined) {
  if (!token || !/^[A-Za-z0-9_-]{32,64}$/.test(token)) return;
  const hash = tokenHash(token);
  invalidateSozlukSessionCacheByTokenHash(hash);
  const db = getSozlukDatabase();
  await revokeAuthorSessionByTokenHash(db, hash);
}
