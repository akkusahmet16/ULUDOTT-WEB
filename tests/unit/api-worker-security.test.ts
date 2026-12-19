import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { generateKeyPairSync } from "node:crypto";
import {
  sanitizeAnalyticsPath,
  categorizeReferrer,
  hashAnalyticsVisitor,
} from "../../src/modules/admin/application/analytics-service.ts";
import { fetchSksRoster } from "../../src/modules/community/application/sks-sync.ts";
import {
  isSameOriginRequest,
  extractTrustedClientIp,
} from "../../src/modules/community/application/http-security.ts";
import { GoogleWalletAdapter } from "../../src/modules/wallet/google/google-adapter.ts";
import { googleReadiness } from "../../src/lib/config/wallet.ts";
import { buildSubmissionRequestHash } from "../../src/modules/forms/application/submit-form.ts";
import {
  isSafeRelativePath,
  isSafeExternalHttpsUrl,
  isSafeLinkUrl,
  normalizeOptionalHttpsUrl,
} from "../../src/modules/site-settings/domain/url-validation.ts";
import { archiveSchema } from "../../src/modules/site-settings/domain/archives.ts";
import { homepageSettingsSchema, defaultHomepageSettings } from "../../src/modules/site-settings/domain/homepage.ts";
import { sponsorsSettingsSchema } from "../../src/modules/site-settings/domain/sponsors.ts";
import { ulujamSettingsSchema, defaultUlujamSettings } from "../../src/modules/site-settings/domain/ulujam.ts";
import { eventCtaUrl, eventInput } from "../../src/modules/publication/domain.ts";

describe("api-worker security remediation tests", () => {
  describe("SKS snapshot & credential removal (API-01, API-02)", () => {
    it("sks-members-snapshot.json contains zero PII records", () => {
      const raw = readFileSync(
        join(process.cwd(), "src/db/seeds/sks-members-snapshot.json"),
        "utf8",
      );
      const parsed = JSON.parse(raw) as { list?: unknown[] };
      expect(parsed).toEqual({ list: [] });
    });

    it("fetchSksRoster throws when BUU_SKS credentials are unset", async () => {
      const prevUser = process.env.BUU_SKS_USERNAME;
      const prevPass = process.env.BUU_SKS_PASSWORD;
      delete process.env.BUU_SKS_USERNAME;
      delete process.env.BUU_SKS_PASSWORD;
      try {
        await expect(fetchSksRoster()).rejects.toThrow("SKS_CREDENTIALS_MISSING");
      } finally {
        if (prevUser !== undefined) process.env.BUU_SKS_USERNAME = prevUser;
        if (prevPass !== undefined) process.env.BUU_SKS_PASSWORD = prevPass;
      }
    });
  });

  describe("Community HTTP security helpers (API-13, API-23)", () => {
    it("isSameOriginRequest rejects cross-site and mismatched origins", () => {
      vi.stubEnv("NODE_ENV", "test");
      vi.stubEnv("APP_URL", "https://uludott.com");
      vi.stubEnv("DATABASE_URL", "postgresql://user:pass@localhost:5432/db");
      vi.stubEnv("OBJECT_STORAGE_ENDPOINT", "https://s3.example.com");
      vi.stubEnv("OBJECT_STORAGE_REGION", "us-east-1");
      vi.stubEnv("OBJECT_STORAGE_BUCKET", "bucket");
      vi.stubEnv("OBJECT_STORAGE_ACCESS_KEY", "ak");
      vi.stubEnv("OBJECT_STORAGE_SECRET_KEY", "sk");
      try {
        expect(
          isSameOriginRequest(
            new Request("https://uludott.com/api/community/verify", {
              method: "POST",
              headers: { origin: "https://uludott.com", "sec-fetch-site": "same-origin" },
            }),
          ),
        ).toBe(true);
        expect(
          isSameOriginRequest(
            new Request("https://uludott.com/api/community/verify", {
              method: "POST",
              headers: { origin: "https://evil.example", "sec-fetch-site": "cross-site" },
            }),
          ),
        ).toBe(false);
        expect(
          isSameOriginRequest(
            new Request("https://uludott.com/api/community/verify", {
              method: "POST",
            }),
          ),
        ).toBe(false);
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it("extractTrustedClientIp uses rightmost forwarded hop when proxy headers absent", () => {
      const req = new Request("https://uludott.com/api/analytics/track", {
        headers: { "x-forwarded-for": "1.2.3.4, 198.51.100.42" },
      });
      expect(extractTrustedClientIp(req)).toBe("198.51.100.42");
      const reqInvalid = new Request("https://uludott.com/api/analytics/track", {
        headers: { "x-real-ip": "not-an-ip; drop table" },
      });
      expect(extractTrustedClientIp(reqInvalid)).toBe("unknown");
    });
  });

  describe("Analytics privacy, HMAC hashing & referrer matching (API-04, API-23)", () => {
    it("redacts private token paths including locale-prefixed variants", () => {
      for (const path of [
        "/kart/secret-token-123",
        "/takim/secret-token-123",
        "/yayin-onayi/secret-token-123",
        "/admin/settings",
        "/api/admin/users",
        "/en/kart/secret-token-123",
        "/KART/secret",
        "/kart%2Fsecret",
      ]) {
        expect(sanitizeAnalyticsPath(path)).toBeNull();
      }
      expect(sanitizeAnalyticsPath("/etkinlikler/ulujam-2026?utm=foo")).toBe(
        "/etkinlikler/ulujam-2026",
      );
      expect(sanitizeAnalyticsPath("/")).toBe("/");
    });

    it("categorizeReferrer matches exact domains and subdomains only", () => {
      expect(categorizeReferrer("box.com")).toBe("Web Sitesi");
      expect(categorizeReferrer("myproject.com")).toBe("Web Sitesi");
      expect(categorizeReferrer("notgoogle.com")).toBe("Web Sitesi");
      expect(categorizeReferrer("www.google.com.tr")).toBe("Arama");
      expect(categorizeReferrer("t.co")).toBe("Sosyal");
      expect(categorizeReferrer("x.com")).toBe("Sosyal");
      expect(categorizeReferrer("sub.instagram.com")).toBe("Sosyal");
      expect(categorizeReferrer(null)).toBe("Doğrudan");
    });

    it("hashAnalyticsVisitor returns 32-char HMAC hex digest distinct per day", () => {
      const h1 = hashAnalyticsVisitor("203.0.113.1", "Mozilla/5.0", "2026-01-01");
      const h2 = hashAnalyticsVisitor("203.0.113.1", "Mozilla/5.0", "2026-01-02");
      expect(h1).toMatch(/^[a-f0-9]{32}$/);
      expect(h1).not.toBe(h2);
    });
  });

  describe("Google Wallet adapter & readiness (API-24, AUTH-19)", () => {
    it("createCommunitySaveLink rejects invalid origins and uses 10-minute TTL", () => {
      const { privateKey } = generateKeyPairSync("rsa", {
        modulusLength: 2048,
        privateKeyEncoding: { type: "pkcs8", format: "pem" },
        publicKeyEncoding: { type: "spki", format: "pem" },
      });
      const adapter = new GoogleWalletAdapter({
        issuerId: "3388000000023208403",
        clientEmail: "wallet@example.iam.gserviceaccount.com",
        privateKey,
        appOrigin: "https://uludott.com",
      });
      expect(() =>
        adapter.createCommunitySaveLink("grant-1", "https://evil.example"),
      ).toThrow("SAVE_ORIGIN");
      expect(() =>
        adapter.createCommunitySaveLink("grant-1", "https://uludott.com/path"),
      ).toThrow("SAVE_ORIGIN");

      const saveUrl = adapter.createCommunitySaveLink("grant-1");
      const token = saveUrl.replace("https://pay.google.com/gp/v/save/", "");
      const payload = JSON.parse(
        Buffer.from(token.split(".")[1], "base64url").toString("utf8"),
      ) as { iat: number; exp: number; origins: string[] };
      expect(payload.exp - payload.iat).toBe(600);
      expect(payload.origins).toEqual(["uludott.com"]);
    });

    it("googleReadiness returns unconfigured when credentials file is invalid/missing", () => {
      expect(
        googleReadiness({
          NODE_ENV: "test",
          GOOGLE_WALLET_ISSUER_ID: "3388000000023208403",
          GOOGLE_WALLET_MODE: "demo",
          GOOGLE_WALLET_CREDENTIALS_FILE: "/nonexistent/creds.json",
        }),
      ).toBe("unconfigured");
    });
  });

  describe("Submission idempotency file manifest (API-11)", () => {
    it("changes requestHash when uploaded file content or name changes", async () => {
      const base = { email: "ada@example.com" };
      const v = "10000000-0000-4000-8000-000000000001";
      const h1 = await buildSubmissionRequestHash(base, v, [
        { fieldKey: "cv", fileName: "cv.pdf", mimeType: "application/pdf", byteSize: 10, sha256: "a".repeat(64) },
      ]);
      const h2 = await buildSubmissionRequestHash(base, v, [
        { fieldKey: "cv", fileName: "cv.pdf", mimeType: "application/pdf", byteSize: 10, sha256: "b".repeat(64) },
      ]);
      const h3 = await buildSubmissionRequestHash(base, v, []);
      expect(h1).not.toBe(h2);
      expect(h1).not.toBe(h3);
    });
  });

  describe("Strict URL validation across site settings & events (API-17)", () => {
    it("rejects dangerous schemes, http:, protocol-relative and backslash paths", () => {
      expect(isSafeRelativePath("/hakkimizda#yonetim")).toBe(true);
      expect(isSafeRelativePath("//evil.com")).toBe(false);
      expect(isSafeRelativePath("/\\evil.com")).toBe(false);
      expect(isSafeExternalHttpsUrl("https://uludott.com/path")).toBe(true);
      expect(isSafeExternalHttpsUrl("http://uludott.com/path")).toBe(false);
      expect(isSafeExternalHttpsUrl("https://user:pass@uludott.com/")).toBe(false);
      expect(isSafeLinkUrl("javascript:alert(1)")).toBe(false);
      expect(isSafeLinkUrl("vbscript:msgbox(1)")).toBe(false);
      expect(isSafeLinkUrl("data:text/html,<script>alert(1)</script>")).toBe(false);

      expect(normalizeOptionalHttpsUrl("javascript:alert(1)")).toBeNull();
      expect(normalizeOptionalHttpsUrl("data:text/html,hi")).toBeNull();
      expect(normalizeOptionalHttpsUrl("http://itch.io/game")).toBeNull();
      expect(normalizeOptionalHttpsUrl("uludott.itch.io/my-game")).toBe(
        "https://uludott.itch.io/my-game",
      );
      expect(normalizeOptionalHttpsUrl("")).toBe("");
    });

    it("archiveSchema rejects javascript: itchUrl instead of prepending https://", () => {
      const bad = archiveSchema.safeParse({
        year: 2026,
        description: "",
        position: 0,
        published: false,
        gallery: [],
        games: [{ rank: 1, title: "Test", team: "", image: "", itchUrl: "javascript:alert(1)", description: "" }],
      });
      expect(bad.success).toBe(false);

      const good = archiveSchema.safeParse({
        year: 2026,
        description: "",
        position: 0,
        published: false,
        gallery: [],
        games: [{ rank: 1, title: "Test", team: "", image: "/community/a.webp", itchUrl: "uludott.itch.io/test", description: "" }],
      });
      expect(good.success).toBe(true);
      if (good.success) {
        expect(good.data.games[0].itchUrl).toBe("https://uludott.itch.io/test");
      }
    });

    it("homepage, sponsors, ulujam and event schemas enforce strict URLs", () => {
      const badHome = homepageSettingsSchema.safeParse({
        ...defaultHomepageSettings,
        communityWorld: {
          ...defaultHomepageSettings.communityWorld,
          boardButtonUrl: "javascript:alert(1)",
        },
      });
      expect(badHome.success).toBe(false);

      const badSponsor = sponsorsSettingsSchema.safeParse({
        title: "Sponsors",
        sponsors: [
          {
            id: "s1",
            name: "Bad",
            logoUrl: "/community/s1.webp",
            websiteUrl: "javascript:alert(1)",
            position: 1,
            visible: true,
          },
        ],
      });
      expect(badSponsor.success).toBe(false);

      const badUlujam = ulujamSettingsSchema.safeParse({
        ...defaultUlujamSettings,
        applicationUrl: "data:text/html,x",
      });
      expect(badUlujam.success).toBe(false);

      expect(eventCtaUrl("/\\evil.com")).toBe(false);
      expect(eventCtaUrl("http://example.com")).toBe(false);
      expect(eventCtaUrl("https://example.com/ok")).toBe(true);
      expect(eventCtaUrl("/etkinlikler/ulujam")).toBe(true);

      const badPoster = eventInput.safeParse({
        title: "Test Event",
        slug: "test-event",
        kind: "general",
        posterUrl: "javascript:alert(1)",
      });
      expect(badPoster.success).toBe(false);
    });
  });

  describe("Community verify SKS-only mode (VULN-H04)", () => {
    it("blocks roster-only name+email verification when COMMUNITY_VERIFY_MODE=sks_only", async () => {
      const prev = process.env.COMMUNITY_VERIFY_MODE;
      process.env.COMMUNITY_VERIFY_MODE = "sks_only";
      try {
        const { POST } = await import(
          "../../src/app/api/community/verify/route.ts"
        );
        const res = await POST(
          new Request("https://uludott.com/api/community/verify", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              fullName: "Ada Lovelace",
              email: "ada@example.com",
            }),
          }),
        );
        expect(res.status).toBe(403);
        expect(await res.json()).toEqual({ ok: false, error: "sksRequired" });
      } finally {
        if (prev === undefined) delete process.env.COMMUNITY_VERIFY_MODE;
        else process.env.COMMUNITY_VERIFY_MODE = prev;
      }
    });
  });
});
