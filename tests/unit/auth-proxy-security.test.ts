import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { proxy } from "../../src/proxy";
import {
  NEXT_CONFIG_PRIVATE_HEADER_SOURCES,
  PRIVATE_API_PREFIXES,
  isPrivateRoutePath,
} from "../../src/config/routes.config";
import {
  getCsrfCookieName,
  issueCsrf,
  issueOrReuseCsrf,
  verifyCsrf,
} from "../../src/lib/auth/csrf";
import {
  getAuthCookiePolicy,
  getCookieOptions,
  getSessionCookieName,
} from "../../src/lib/auth/session";
import { extractClientIp } from "../../src/lib/security/client-ip";
import { edgeDecision } from "../../src/lib/security/edge-policy";
import {
  resetRateLimitCleanupStateForTest,
  shouldCleanupRateLimits,
} from "../../src/lib/security/rate-limit";
import {
  botConfiguration,
  getAllowedTurnstileHostnames,
  verifyBotToken,
} from "../../src/lib/security/turnstile";
import { validateExternalUrl } from "../../src/lib/security/url-policy";
import { readJson } from "../../src/lib/http/read-json";

beforeEach(() => {
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("APP_URL", "https://uludott.com.tr");
  vi.stubEnv("AUTH_ENCRYPTION_KEY", "ab".repeat(32));
  vi.stubEnv("DATABASE_URL", "postgresql://test:test@127.0.0.1:5432/test");
  vi.stubEnv("OBJECT_STORAGE_ENDPOINT", "https://storage.uludott.com.tr");
  vi.stubEnv("OBJECT_STORAGE_REGION", "test-region");
  vi.stubEnv("OBJECT_STORAGE_BUCKET", "test-bucket");
  vi.stubEnv("OBJECT_STORAGE_ACCESS_KEY", "test-access");
  vi.stubEnv("OBJECT_STORAGE_SECRET_KEY", "test-secret");
  resetRateLimitCleanupStateForTest();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("proxy header sanitization & internal rewrites", () => {
  it("strips spoofed x-sozluk-host and x-uludott-origin headers on main-domain page requests", () => {
    const req = new NextRequest("https://uludott.com.tr/hakkimizda", {
      headers: {
        host: "uludott.com.tr",
        "x-sozluk-host": "1",
        "x-uludott-origin": "leaked-secret",
      },
    });
    const res = proxy(req);
    expect(res.headers.get("x-middleware-request-x-sozluk-host")).toBeNull();
    expect(res.headers.get("x-middleware-request-x-uludott-origin")).toBeNull();
  });

  it("rewrites sozluk subdomain internally without downgrading protocol to http:", () => {
    const req = new NextRequest("https://sozluk.uludott.com.tr/yazar/test", {
      headers: {
        host: "sozluk.uludott.com.tr",
        "x-uludott-origin": "leaked-secret",
      },
    });
    const res = proxy(req);
    expect(res.headers.get("x-middleware-rewrite")).toBe(
      "https://sozluk.uludott.com.tr/sozluk/yazar/test",
    );
    expect(res.headers.get("x-middleware-request-x-sozluk-host")).toBe("1");
    expect(res.headers.get("x-middleware-request-x-uludott-origin")).toBeNull();
  });
});

describe("private route & header prefixes", () => {
  it("includes /api/sozluk, /api/community, and /l/:path* in private policies", () => {
    expect(PRIVATE_API_PREFIXES).toContain("/api/sozluk");
    expect(PRIVATE_API_PREFIXES).toContain("/api/community");
    expect(NEXT_CONFIG_PRIVATE_HEADER_SOURCES).toContain("/l/:path*");
    expect(NEXT_CONFIG_PRIVATE_HEADER_SOURCES).toContain("/api/sozluk/:path*");
    expect(NEXT_CONFIG_PRIVATE_HEADER_SOURCES).toContain("/api/community/:path*");
    expect(isPrivateRoutePath("/api/sozluk/auth/google/callback")).toBe(true);
    expect(isPrivateRoutePath("/api/community/feed")).toBe(true);
  });
});

describe("dynamic cookie policy & CSRF reuse", () => {
  it("computes auth cookie policy dynamically from APP_URL and rejects non-HTTPS in production", () => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("APP_URL", "http://127.0.0.1:3001");
    expect(getAuthCookiePolicy()).toEqual({
      sessionName: "uludott_admin_local",
      csrfName: "uludott_csrf_local",
      secure: false,
    });
    expect(getSessionCookieName()).toBe("uludott_admin_local");
    expect(getCsrfCookieName()).toBe("uludott_csrf_local");
    expect(getCookieOptions().secure).toBe(false);

    vi.stubEnv("APP_URL", "https://uludott.com.tr");
    expect(getAuthCookiePolicy()).toEqual({
      sessionName: "__Host-uludott_admin",
      csrfName: "__Host-uludott_csrf",
      secure: true,
    });
    expect(getCookieOptions().secure).toBe(true);

    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("APP_URL", "http://uludott.com.tr");
    expect(() => getAuthCookiePolicy()).toThrow("APP_URL");
  });

  it("reuses a valid non-expired CSRF cookie token unless forceRotate is set", () => {
    const existing = issueCsrf("session-token-1");
    const req = new Request("https://uludott.com.tr/api/admin/csrf", {
      headers: {
        Cookie: `${getCsrfCookieName()}=${existing}`,
      },
    });
    expect(issueOrReuseCsrf(req, "session-token-1")).toBe(existing);
    expect(
      issueOrReuseCsrf(req, "session-token-1", { forceRotate: true }),
    ).not.toBe(existing);
    expect(issueOrReuseCsrf(req, "different-session")).not.toBe(existing);

    const postReq = new Request("https://uludott.com.tr/api/admin/logout", {
      method: "POST",
      headers: {
        Origin: "https://uludott.com.tr",
        Cookie: `${getSessionCookieName()}=session-token-1; ${getCsrfCookieName()}=${existing}`,
        "x-csrf-token": existing,
      },
    });
    expect(() => verifyCsrf(postReq)).not.toThrow();
  });
});

describe("client IP extraction", () => {
  it("validates IP headers and ignores spoofed/malformed values", () => {
    expect(
      extractClientIp(
        new Request("https://uludott.com.tr", {
          headers: { "cf-connecting-ip": "203.0.113.10" },
        }),
      ),
    ).toBe("203.0.113.10");
    expect(
      extractClientIp(
        new Request("https://uludott.com.tr", {
          headers: {
            "cf-connecting-ip": "not-an-ip",
            "x-real-ip": "2001:db8::1",
          },
        }),
      ),
    ).toBe("2001:db8::1");
    expect(
      extractClientIp(
        new Request("https://uludott.com.tr", {
          headers: { "x-forwarded-for": "198.51.100.4, 10.0.0.1" },
        }),
      ),
    ).toBe("198.51.100.4");
    expect(
      extractClientIp(
        new Request("https://uludott.com.tr", {
          headers: { "x-forwarded-for": "bad;header" },
        }),
      ),
    ).toBe("unknown");
  });
});

describe("rate-limit cleanup throttling", () => {
  it("runs cleanup at most once per 60 seconds per process", () => {
    expect(shouldCleanupRateLimits(100_000)).toBe(true);
    expect(shouldCleanupRateLimits(130_000)).toBe(false);
    expect(shouldCleanupRateLimits(159_999)).toBe(false);
    expect(shouldCleanupRateLimits(160_000)).toBe(true);
  });
});

describe("turnstile fail-closed & subdomain allowlist", () => {
  it("fails closed in production when TURNSTILE_MODE is unset or invalid", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("TURNSTILE_MODE", "");
    expect(botConfiguration().required).toBe(true);
    await expect(verifyBotToken("tok", "form_submit")).rejects.toMatchObject({
      status: 503,
    });

    vi.stubEnv("TURNSTILE_MODE", "invalid");
    await expect(verifyBotToken("tok", "form_submit")).rejects.toMatchObject({
      status: 503,
    });

    vi.stubEnv("TURNSTILE_MODE", "disabled");
    await expect(verifyBotToken("tok", "form_submit")).resolves.toBeUndefined();
  });

  it("allows configured main host and sozluk subdomain while rejecting unrelated hosts", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("TURNSTILE_MODE", "required");
    vi.stubEnv("TURNSTILE_SECRET_KEY", "secret");
    vi.stubEnv("APP_URL", "https://uludott.com.tr");

    expect(getAllowedTurnstileHostnames()).toContain("uludott.com.tr");
    expect(getAllowedTurnstileHostnames()).toContain("sozluk.uludott.com.tr");

    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        Response.json({
          success: true,
          action: "form_submit",
          hostname: "sozluk.uludott.com.tr",
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          success: true,
          action: "form_submit",
          hostname: "evil.uludott.com.tr",
        }),
      );

    await expect(
      verifyBotToken("valid-token", "form_submit"),
    ).resolves.toBeUndefined();
    await expect(
      verifyBotToken("valid-token", "form_submit"),
    ).rejects.toMatchObject({ status: 403 });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });
});

describe("url-policy trailing FQDN dots", () => {
  it.each([
    "https://localhost./",
    "https://foo.localhost./",
    "https://foo.local./",
    "https://127.0.0.1./",
  ])("rejects internal/local host with trailing dot: %s", (url) => {
    expect(() => validateExternalUrl(url, "link")).toThrow("URL_POLICY");
  });

  it("accepts valid external HTTPS links", () => {
    expect(validateExternalUrl("https://uludott.com.tr/oyunlar", "link")).toBe(
      "https://uludott.com.tr/oyunlar",
    );
  });
});

describe("edge-policy fanzin limit & readJson hardening", () => {
  it("allows up to 1 MiB JSON on /api/admin/fanzin and keeps 128 KiB elsewhere", () => {
    expect(
      edgeDecision(
        new Request("https://uludott.com.tr/api/admin/fanzin", {
          method: "POST",
          headers: {
            "content-type": "Application/JSON; charset=utf-8",
            "content-length": String(512 * 1024),
          },
          body: "x",
        }),
      ),
    ).toBeNull();
    expect(
      edgeDecision(
        new Request("https://uludott.com.tr/api/admin/fanzin", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "content-length": String(1024 * 1024 + 1),
          },
          body: "x",
        }),
      ),
    ).toBe(413);
    expect(
      edgeDecision(
        new Request("https://uludott.com.tr/api/admin/fanzin", {
          method: "POST",
          headers: {
            "content-type": "text/plain",
            "content-length": String(256 * 1024),
          },
          body: "x",
        }),
      ),
    ).toBe(413);
  });

  it("parses JSON with uppercase Content-Type and swallows reader.cancel() rejections", async () => {
    const req = new Request("https://uludott.com.tr/api/test", {
      method: "POST",
      headers: { "content-type": "Application/JSON; charset=UTF-8" },
      body: JSON.stringify({ ok: true }),
    });
    expect(await readJson(req)).toEqual({ ok: true });

    const cancellingStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(100));
      },
      cancel() {
        return Promise.reject(new Error("cancel failure"));
      },
    });
    const bigReq = new Request("https://uludott.com.tr/api/test", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: cancellingStream,
      duplex: "half",
    } as RequestInit);
    await expect(readJson(bigReq, 16)).rejects.toThrow("İstek çok büyük");
  });
});
