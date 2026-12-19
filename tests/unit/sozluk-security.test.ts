import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  cookies: new Map<string, string>(),
  findAuthorByGoogleSub: vi.fn(),
  findAuthorByEmail: vi.fn(),
  findAuthorByIdentifier: vi.fn(),
  findAuthorByNick: vi.fn(),
  linkAuthorGoogleSub: vi.fn(),
  insertAuthor: vi.fn(),
  insertAuthorSession: vi.fn(),
  findActiveAuthorSession: vi.fn(),
  revokeAuthorSessionByTokenHash: vi.fn(),
  findEntryById: vi.fn(),
  findTopicById: vi.fn(),
  updateEntryContent: vi.fn(),
  upsertEntryVote: vi.fn(),
  toggleEntryFavorite: vi.fn(),
  insertEntryReport: vi.fn(),
  searchTopicsByQuery: vi.fn(),
  listRandomTopicSlugPool: vi.fn(),
  findTopicBySlug: vi.fn(),
}));

vi.mock("server-only", () => ({}));

vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => {
      const value = state.cookies.get(name);
      return value === undefined ? undefined : { name, value };
    },
  }),
}));

vi.mock("../../src/lib/config/auth.ts", () => ({
  authKey: () => Buffer.alloc(32, 7),
}));

vi.mock("../../src/lib/database/client.ts", () => ({
  getSozlukDatabase: () => ({}),
}));

vi.mock("../../src/lib/database/transaction.ts", () => ({
  withSozlukTransaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn({}),
}));

vi.mock("../../src/modules/sozluk/infrastructure/sozluk-repository.ts", () => ({
  MAX_SEARCH_QUERY_LENGTH: 80,
  MAX_SEARCH_RESULTS: 25,
  escapeLikePattern: (raw: string) => raw.replace(/[\\%_]/g, "\\$&"),
  findAuthorByGoogleSub: state.findAuthorByGoogleSub,
  findAuthorByEmail: state.findAuthorByEmail,
  findAuthorByIdentifier: state.findAuthorByIdentifier,
  findAuthorByNick: state.findAuthorByNick,
  linkAuthorGoogleSub: state.linkAuthorGoogleSub,
  insertAuthor: state.insertAuthor,
  insertAuthorSession: state.insertAuthorSession,
  findActiveAuthorSession: state.findActiveAuthorSession,
  revokeAuthorSessionByTokenHash: state.revokeAuthorSessionByTokenHash,
  findEntryById: state.findEntryById,
  findTopicById: state.findTopicById,
  updateEntryContent: state.updateEntryContent,
  upsertEntryVote: state.upsertEntryVote,
  toggleEntryFavorite: state.toggleEntryFavorite,
  insertEntryReport: state.insertEntryReport,
  searchTopicsByQuery: state.searchTopicsByQuery,
  listRandomTopicSlugPool: state.listRandomTopicSlugPool,
  findTopicBySlug: state.findTopicBySlug,
  createTopic: vi.fn(),
  ensureDefaultChannels: vi.fn(),
  findChannelBySlug: vi.fn(),
  findTopicByNormalizedTitle: vi.fn(),
  getRandomTopicSlug: vi.fn(),
  getViewerEntryStates: vi.fn(),
  insertEntry: vi.fn(),
  listActiveChannels: vi.fn(),
  listAuthorEntriesAndStats: vi.fn(),
  listLeftFrameTopics: vi.fn(),
  listPopularStreamEntries: vi.fn(),
  listTopicEntries: vi.fn(),
  softDeleteEntryRecord: vi.fn(),
}));

import {
  assertSozlukSameOrigin,
  clearSozlukRateLimits,
  enforceSozlukRateLimit,
  isHttpsRequest,
  readSozlukJson,
  resolveSozlukOrigin,
  sozlukErrorResponse,
} from "../../src/modules/sozluk/application/sozluk-http.ts";
import {
  authenticateWithGoogleProfile,
  clearSozlukSessionCache,
  completeGoogleOnboarding,
  createGoogleOnboardingToken,
  invalidateSozlukSessionCacheByAuthor,
  logoutSozlukSession,
  resolveSozlukSession,
  SOZLUK_OAUTH_STATE_COOKIE,
  verifyGoogleOnboardingToken,
} from "../../src/modules/sozluk/application/sozluk-auth-service.ts";
import {
  favoriteSozlukEntry,
  getSozlukAuthorPage,
  getSozlukRandomSlug,
  invalidateSidebarCache,
  reportSozlukEntry,
  updateSozlukEntry,
  voteSozlukEntry,
} from "../../src/modules/sozluk/application/sozluk-service.ts";
import { GET as googleCallbackGet } from "../../src/app/api/sozluk/auth/google/callback/route.ts";
import { POST as completePost } from "../../src/app/api/sozluk/auth/google/complete/route.ts";
import { POST as logoutPost } from "../../src/app/api/sozluk/auth/logout/route.ts";
import { POST as entriesPost } from "../../src/app/api/sozluk/entries/route.ts";
import {
  DELETE as entryDelete,
  PATCH as entryPatch,
} from "../../src/app/api/sozluk/entries/[id]/route.ts";
import { POST as votePost } from "../../src/app/api/sozluk/entries/[id]/vote/route.ts";
import { POST as favoritePost } from "../../src/app/api/sozluk/entries/[id]/favorite/route.ts";
import { POST as reportPost } from "../../src/app/api/sozluk/entries/[id]/report/route.ts";
import { POST as topicsPost } from "../../src/app/api/sozluk/topics/route.ts";
import { GET as searchGet } from "../../src/app/api/sozluk/search/route.ts";

const VALID_UUID = "11111111-1111-4111-8111-111111111111";
const OTHER_UUID = "22222222-2222-4222-8222-222222222222";
const VALID_TOKEN = "a".repeat(43);

describe("Ulusözlük güvenlik ve bütünlük sertleştirmeleri", () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    vi.clearAllMocks();
    state.cookies.clear();
    clearSozlukSessionCache();
    clearSozlukRateLimits();
    invalidateSidebarCache();
    process.env.APP_URL = "https://uludott.com.tr";
    process.env.GOOGLE_CLIENT_ID = "client-id";
    process.env.GOOGLE_CLIENT_SECRET = "client-secret";
    vi.stubEnv("NODE_ENV", "production");
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    process.env = { ...originalEnv };
  });

  it("Host allowlist uygular ve production'da x-forwarded-proto spoofing'ini yok sayar", () => {
    const spoofedReq = new Request("https://uludott.com.tr/api/sozluk/auth/google", {
      headers: {
        host: "evil.example",
        "x-forwarded-proto": "http",
      },
    });
    expect(isHttpsRequest(spoofedReq)).toBe(true);
    expect(resolveSozlukOrigin(spoofedReq)).toEqual({
      origin: "https://uludott.com.tr",
      isSubdomain: false,
    });

    const subReq = new Request("https://sozluk.uludott.com.tr/api/sozluk/auth/google", {
      headers: {
        host: "sozluk.uludott.com.tr",
        "x-forwarded-proto": "http",
      },
    });
    expect(isHttpsRequest(subReq)).toBe(true);
    expect(resolveSozlukOrigin(subReq)).toEqual({
      origin: "https://sozluk.uludott.com.tr",
      isSubdomain: true,
    });
  });

  it("assertSozlukSameOrigin güvenilir olmayan Origin ve cross-site/same-site isteklerini reddeder", () => {
    const okReq = new Request("https://sozluk.uludott.com.tr/api/sozluk/entries", {
      method: "POST",
      headers: {
        origin: "https://sozluk.uludott.com.tr",
        "sec-fetch-site": "same-origin",
      },
    });
    expect(() => assertSozlukSameOrigin(okReq)).not.toThrow();

    const missingOrigin = new Request("https://sozluk.uludott.com.tr/api/sozluk/entries", {
      method: "POST",
    });
    expect(() => assertSozlukSameOrigin(missingOrigin)).toThrow("SOZLUK_CSRF_REJECTED");

    const siblingSubdomain = new Request("https://sozluk.uludott.com.tr/api/sozluk/entries", {
      method: "POST",
      headers: {
        origin: "https://evil.uludott.com.tr",
        "sec-fetch-site": "same-site",
      },
    });
    expect(() => assertSozlukSameOrigin(siblingSubdomain)).toThrow("SOZLUK_CSRF_REJECTED");

    const crossSite = new Request("https://sozluk.uludott.com.tr/api/sozluk/entries", {
      method: "POST",
      headers: {
        origin: "https://sozluk.uludott.com.tr",
        "sec-fetch-site": "cross-site",
      },
    });
    expect(() => assertSozlukSameOrigin(crossSite)).toThrow("SOZLUK_CSRF_REJECTED");
  });

  it("tüm Sözlük POST/PATCH/DELETE endpoint'lerinde CSRF/Origin kontrolünü uygular", async () => {
    const ctx = { params: Promise.resolve({ id: VALID_UUID }) };
    const makeCrossReq = (method: string) =>
      new Request("https://sozluk.uludott.com.tr/api/sozluk/test", {
        method,
        headers: {
          origin: "https://evil.example",
          "sec-fetch-site": "cross-site",
        },
      });

    const responses = await Promise.all([
      logoutPost(makeCrossReq("POST")),
      completePost(makeCrossReq("POST")),
      entriesPost(makeCrossReq("POST")),
      entryPatch(makeCrossReq("PATCH"), ctx),
      entryDelete(makeCrossReq("DELETE"), ctx),
      votePost(makeCrossReq("POST"), ctx),
      favoritePost(makeCrossReq("POST"), ctx),
      reportPost(makeCrossReq("POST"), ctx),
      topicsPost(makeCrossReq("POST")),
    ]);

    for (const res of responses) {
      expect(res.status).toBe(403);
    }
  });

  it("readSozlukJson boyut sınırını, Content-Type'ı ve bozuk JSON'u doğru denetler", async () => {
    const valid = new Request("https://uludott.com.tr/api/sozluk/entries", {
      method: "POST",
      headers: { "Content-Type": "Application/JSON; charset=utf-8" },
      body: JSON.stringify({ content: "merhaba" }),
    });
    await expect(readSozlukJson(valid, 1024)).resolves.toEqual({ content: "merhaba" });

    const wrongType = new Request("https://uludott.com.tr/api/sozluk/entries", {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: "hello",
    });
    await expect(readSozlukJson(wrongType, 1024)).rejects.toThrow("SOZLUK_UNSUPPORTED_MEDIA_TYPE");

    const tooLarge = new Request("https://uludott.com.tr/api/sozluk/entries", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: "x".repeat(200) }),
    });
    await expect(readSozlukJson(tooLarge, 64)).rejects.toThrow("SOZLUK_PAYLOAD_TOO_LARGE");
    expect(sozlukErrorResponse(new Error("SOZLUK_PAYLOAD_TOO_LARGE")).status).toBe(413);
  });

  it("verifyGoogleOnboardingToken fazladan nokta segmentlerini reddeder", () => {
    const valid = createGoogleOnboardingToken("sub-123", "yazar@uludott.com.tr");
    expect(verifyGoogleOnboardingToken(valid)).toMatchObject({
      sub: "sub-123",
      email: "yazar@uludott.com.tr",
    });
    expect(verifyGoogleOnboardingToken(`${valid}.extra`)).toBeNull();
    expect(verifyGoogleOnboardingToken("a.b.c")).toBeNull();
  });

  it("Google profil eşleştirmesinde yalnız doğrulanmış e-posta kullanır ve mevcut googleSub üzerine yazmaz", async () => {
    state.findAuthorByGoogleSub.mockResolvedValue(null);
    state.findAuthorByEmail.mockResolvedValue({
      id: VALID_UUID,
      nick: "mevcut",
      rank: "yazar",
      status: "active",
      bio: "",
      googleSub: "existing-sub",
    });

    await expect(
      authenticateWithGoogleProfile({ sub: "attacker-sub", email: "user@uludott.com.tr" }),
    ).rejects.toThrow("SOZLUK_GOOGLE_LINK_CONFLICT");
    expect(state.findAuthorByEmail).toHaveBeenCalledWith(expect.anything(), "user@uludott.com.tr");
    expect(state.findAuthorByIdentifier).not.toHaveBeenCalled();
    expect(state.linkAuthorGoogleSub).not.toHaveBeenCalled();

    // Eşzamanlı yarışta linkAuthorGoogleSub false dönerse hata verir.
    state.findAuthorByEmail.mockResolvedValue({
      id: VALID_UUID,
      nick: "mevcut",
      rank: "yazar",
      status: "active",
      bio: "",
      googleSub: null,
    });
    state.linkAuthorGoogleSub.mockResolvedValue(false);
    await expect(
      authenticateWithGoogleProfile({ sub: "new-sub", email: "user@uludott.com.tr" }),
    ).rejects.toThrow("SOZLUK_GOOGLE_LINK_CONFLICT");

    // Başarılı bağlamada oturum açar.
    state.linkAuthorGoogleSub.mockResolvedValue(true);
    state.insertAuthorSession.mockResolvedValue({ id: "sess-1" });
    const ok = await authenticateWithGoogleProfile({
      sub: "new-sub",
      email: "user@uludott.com.tr",
    });
    expect(ok.kind).toBe("signed_in");
  });

  it("Google onboarding yeni yazara varsayılan caylak rütbesi atar", async () => {
    state.findAuthorByNick.mockResolvedValue(null);
    state.findAuthorByEmail.mockResolvedValue(null);
    state.insertAuthor.mockImplementation(async (_tx, data) => ({
      id: VALID_UUID,
      nick: data.nick,
      rank: data.rank,
      status: "active",
      bio: data.bio,
    }));
    state.insertAuthorSession.mockResolvedValue({ id: "sess-1" });

    const res = await completeGoogleOnboarding(
      { sub: "sub-new", email: "yeni@uludott.com.tr", exp: Date.now() + 60_000 },
      { nick: "yeni_yazar", bio: "selam" },
    );

    expect(state.insertAuthor).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ rank: "caylak" }),
    );
    expect(res.author.rank).toBe("caylak");
  });

  it("OAuth callback strict email_verified === true ister, state cookie temizler ve hata kodlarını ayırır", async () => {
    state.cookies.set(
      SOZLUK_OAUTH_STATE_COOKIE,
      JSON.stringify({ state: "st-1", codeVerifier: "ver-1" }),
    );

    const fetchMock = vi.fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ access_token: "tok" }), { status: 200 }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ sub: "sub-1", email: "u@uludott.com.tr" }),
          { status: 200 },
        ),
      );
    vi.stubGlobal("fetch", fetchMock);

    const req = new Request(
      "https://sozluk.uludott.com.tr/api/sozluk/auth/google/callback?code=c1&state=st-1",
      { headers: { host: "evil.example", "x-forwarded-proto": "http" } },
    );
    const res = await googleCallbackGet(req);
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toBe(
      "https://uludott.com.tr/sozluk?auth_error=email",
    );
    const setCookie = res.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain(`${SOZLUK_OAUTH_STATE_COOKIE}=`);
    expect(setCookie).toContain("Max-Age=0");
    expect(setCookie).toContain("Secure");

    // DB beklenmeyen hata verirse 'banned' yerine 'server_error' döner.
    fetchMock
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ access_token: "tok" }), { status: 200 }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            sub: "sub-1",
            email: "u@uludott.com.tr",
            email_verified: true,
          }),
          { status: 200 },
        ),
      );
    state.findAuthorByGoogleSub.mockRejectedValue(new Error("DB_DOWN"));
    const res2 = await googleCallbackGet(
      new Request(
        "https://sozluk.uludott.com.tr/api/sozluk/auth/google/callback?code=c2&state=st-1",
        { headers: { host: "sozluk.uludott.com.tr" } },
      ),
    );
    expect(res2.headers.get("location")).toBe(
      "https://sozluk.uludott.com.tr/?auth_error=server_error",
    );
  });

  it("sessionCache bypassCache, logout ve yazar bazlı invalidasyon destekler", async () => {
    const authorRow = {
      session: { expiresAt: new Date(Date.now() + 60_000) },
      author: {
        id: VALID_UUID,
        nick: "yazar",
        rank: "yazar",
        status: "active",
        bio: "",
      },
    };
    state.findActiveAuthorSession.mockResolvedValue(authorRow);

    await resolveSozlukSession(VALID_TOKEN);
    await resolveSozlukSession(VALID_TOKEN);
    expect(state.findActiveAuthorSession).toHaveBeenCalledTimes(1);

    await resolveSozlukSession(VALID_TOKEN, { bypassCache: true });
    expect(state.findActiveAuthorSession).toHaveBeenCalledTimes(2);

    invalidateSozlukSessionCacheByAuthor(VALID_UUID);
    await resolveSozlukSession(VALID_TOKEN);
    expect(state.findActiveAuthorSession).toHaveBeenCalledTimes(3);

    await logoutSozlukSession(VALID_TOKEN);
    expect(state.revokeAuthorSessionByTokenHash).toHaveBeenCalledTimes(1);
    await resolveSozlukSession(VALID_TOKEN);
    expect(state.findActiveAuthorSession).toHaveBeenCalledTimes(4);
  });

  it("susturulmuş yazarları, kilitli başlık düzenlemeyi, kendi kendine oy vermeyi ve geçersiz UUID'leri engeller", async () => {
    const mutedAuthor = {
      id: VALID_UUID,
      nick: "muted",
      rank: "yazar",
      status: "muted",
      bio: "",
    };
    await expect(updateSozlukEntry(mutedAuthor, VALID_UUID, "yeni içerik")).rejects.toThrow(
      "SOZLUK_AUTHOR_MUTED",
    );
    await expect(voteSozlukEntry(mutedAuthor, VALID_UUID, 1)).rejects.toThrow(
      "SOZLUK_AUTHOR_MUTED",
    );
    await expect(favoriteSozlukEntry(mutedAuthor, VALID_UUID)).rejects.toThrow(
      "SOZLUK_AUTHOR_MUTED",
    );
    await expect(
      reportSozlukEntry(mutedAuthor, VALID_UUID, { reason: "spam", note: "" }),
    ).rejects.toThrow("SOZLUK_AUTHOR_MUTED");

    const activeAuthor = { ...mutedAuthor, status: "active" };
    await expect(updateSozlukEntry(activeAuthor, "not-a-uuid", "yeni içerik")).rejects.toThrow(
      "SOZLUK_INVALID_ID",
    );

    state.findEntryById.mockResolvedValue({
      id: VALID_UUID,
      topicId: OTHER_UUID,
      authorId: VALID_UUID,
      status: "published",
    });
    state.findTopicById.mockResolvedValue({
      id: OTHER_UUID,
      isLocked: true,
    });
    await expect(updateSozlukEntry(activeAuthor, VALID_UUID, "yeni içerik")).rejects.toThrow(
      "SOZLUK_TOPIC_LOCKED",
    );
    await expect(voteSozlukEntry(activeAuthor, VALID_UUID, 1)).rejects.toThrow(
      "SOZLUK_SELF_VOTE_FORBIDDEN",
    );
  });

  it("search query uzunluk sınırını, çift decode edilmeyen nick'i, rate limit'i ve rastgele havuzu doğrular", async () => {
    const longSearch = await searchGet(
      new Request(`https://uludott.com.tr/api/sozluk/search?q=${"a".repeat(81)}`),
    );
    expect(longSearch.status).toBe(400);

    await expect(getSozlukAuthorPage("%E0%A4%A")).resolves.toBeNull();

    for (let i = 0; i < 3; i += 1) {
      enforceSozlukRateLimit("sozluk_report", VALID_UUID, 3, 60);
    }
    expect(() => enforceSozlukRateLimit("sozluk_report", VALID_UUID, 3, 60)).toThrow(
      "SOZLUK_RATE_LIMITED",
    );

    state.listRandomTopicSlugPool.mockResolvedValue(["ulujam-2026", "oyun-motorlari"]);
    const slug1 = await getSozlukRandomSlug();
    const slug2 = await getSozlukRandomSlug();
    expect(["ulujam-2026", "oyun-motorlari"]).toContain(slug1);
    expect(["ulujam-2026", "oyun-motorlari"]).toContain(slug2);
    expect(state.listRandomTopicSlugPool).toHaveBeenCalledTimes(1);
  });
});
