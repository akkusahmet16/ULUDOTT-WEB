import fs from "node:fs";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { shouldTrackAnalyticsPath } from "../../src/components/analytics/AnalyticsTracker.tsx";
import { buildCsvDocument, escapeCsvCell } from "../../src/lib/ui/csv.ts";
import {
  appendQueryParams,
  extractYouTubeVideoId,
  isSafeGoogleWalletUrl,
  sanitizeHref,
  sanitizeMediaSrc,
} from "../../src/lib/ui/sanitize-src.ts";
import { ContentCard } from "../../src/modules/publication/ui/content-view.tsx";
import { DegreeGames } from "../../src/modules/games/ui/degree-games.tsx";
import type { PublicContent } from "../../src/modules/publication/domain";

describe("Frontend security & robustness remediations", () => {
  describe("FE-01: AnalyticsTracker private token path exclusion", () => {
    it("excludes admin, api, and private capability token routes", () => {
      expect(shouldTrackAnalyticsPath("/admin")).toBe(false);
      expect(shouldTrackAnalyticsPath("/admin/analitik")).toBe(false);
      expect(shouldTrackAnalyticsPath("/api/analytics/track")).toBe(false);
      expect(shouldTrackAnalyticsPath("/kart")).toBe(false);
      expect(shouldTrackAnalyticsPath("/kart/secret-token-value")).toBe(false);
      expect(shouldTrackAnalyticsPath("/takim")).toBe(false);
      expect(shouldTrackAnalyticsPath("/takim/secret-team-token")).toBe(false);
      expect(shouldTrackAnalyticsPath("/yayin-onayi")).toBe(false);
      expect(shouldTrackAnalyticsPath("/yayin-onayi/secret-consent-token")).toBe(false);
    });

    it("continues tracking public routes", () => {
      expect(shouldTrackAnalyticsPath("/")).toBe(true);
      expect(shouldTrackAnalyticsPath("/etkinlikler")).toBe(true);
      expect(shouldTrackAnalyticsPath("/oyunlar")).toBe(true);
      expect(shouldTrackAnalyticsPath("/fanzin")).toBe(true);
      expect(shouldTrackAnalyticsPath("/kart-bilgi")).toBe(true);
      expect(shouldTrackAnalyticsPath(null)).toBe(false);
      expect(shouldTrackAnalyticsPath("")).toBe(false);
    });
  });

  describe("FE-03 / FE-17: URL & media source sanitization", () => {
    it("rejects javascript:, vbscript:, data:, blob:, credentials, and protocol-relative media src", () => {
      expect(sanitizeMediaSrc("javascript:alert(1)", "/fallback.png")).toBe("/fallback.png");
      expect(sanitizeMediaSrc("JavaScript://comment", "/fallback.png")).toBe("/fallback.png");
      expect(sanitizeMediaSrc("vbscript:msgbox(1)", "/fallback.png")).toBe("/fallback.png");
      expect(sanitizeMediaSrc("data:text/html,<script>alert(1)</script>", "/fallback.png")).toBe("/fallback.png");
      expect(sanitizeMediaSrc("data:image/svg+xml,<svg onload=alert(1)>", "/fallback.png")).toBe("/fallback.png");
      expect(sanitizeMediaSrc("blob:https://example.com/123", "/fallback.png")).toBe("/fallback.png");
      expect(sanitizeMediaSrc("//evil.example/a.png", "/fallback.png")).toBe("/fallback.png");
      expect(sanitizeMediaSrc("https://user:pass@example.com/a.png", "/fallback.png")).toBe("/fallback.png");
      expect(sanitizeMediaSrc("/community/a\\b.png", "/fallback.png")).toBe("/fallback.png");
    });

    it("allows valid https, http, root-relative, and legacy intake media paths", () => {
      expect(sanitizeMediaSrc("https://img.itch.zone/a.png")).toBe("https://img.itch.zone/a.png");
      expect(sanitizeMediaSrc("/community/01-anasayfa/hero.webp")).toBe("/community/01-anasayfa/hero.webp");
      expect(sanitizeMediaSrc("//tasarim-girdileri/01-anasayfa/hero.webp")).toBe("/community/01-anasayfa/hero.webp");
      expect(sanitizeMediaSrc("tasarim-girdileri/06-oyunlar/ulujam26-1-oyun.png")).toBe(
        "/community/06-oyunlar/derece/ulujam26-1-oyun-lostpieces.webp",
      );
    });

    it("sanitizes hrefs strictly and suppresses unsafe links in DegreeGames", () => {
      expect(sanitizeHref("javascript:alert(1)")).toBeNull();
      expect(sanitizeHref("vbscript:123")).toBeNull();
      expect(sanitizeHref("data:text/html,hi")).toBeNull();
      expect(sanitizeHref("//evil.example/phish")).toBeNull();
      expect(sanitizeHref("/\\evil.example")).toBeNull();
      expect(sanitizeHref("https://user:pass@example.com")).toBeNull();
      expect(sanitizeHref("https://subzero-41.itch.io/lost-pieces")).toBe(
        "https://subzero-41.itch.io/lost-pieces",
      );
      expect(sanitizeHref("/basvuru/ulujam-2026")).toBe("/basvuru/ulujam-2026");

      const html = renderToStaticMarkup(
        createElement(DegreeGames, {
          customGames: [
            {
              id: "g1",
              title: "Unsafe Game",
              team: "Test Team",
              description: "Test description",
              image: "javascript:alert(1)",
              itchUrl: "javascript:alert(1)",
            },
          ],
        }),
      );
      expect(html).not.toContain("javascript:");
      expect(html).toContain(encodeURIComponent("/community/06-oyunlar/derece-oyunlari-kapak.webp"));
    });

    it("validates YouTube hosts strictly without substring matching", () => {
      expect(extractYouTubeVideoId("https://evil-youtube.com/watch?v=dQw4w9WgXcQ")).toBeNull();
      expect(extractYouTubeVideoId("https://youtube.com.evil.com/watch?v=dQw4w9WgXcQ")).toBeNull();
      expect(extractYouTubeVideoId("https://evil.example/embed/dQw4w9WgXcQ")).toBeNull();
      expect(extractYouTubeVideoId("javascript:alert(1)")).toBeNull();
      expect(extractYouTubeVideoId("https://www.youtube.com/watch?v=dQw4w9WgXcQ")).toBe("dQw4w9WgXcQ");
      expect(extractYouTubeVideoId("https://youtu.be/dQw4w9WgXcQ")).toBe("dQw4w9WgXcQ");
      expect(extractYouTubeVideoId("https://youtube.com/embed/dQw4w9WgXcQ")).toBe("dQw4w9WgXcQ");
      expect(extractYouTubeVideoId("dQw4w9WgXcQ")).toBe("dQw4w9WgXcQ");
    });

    it("validates Google Wallet save URLs strictly", () => {
      expect(isSafeGoogleWalletUrl("https://pay.google.com/gp/v/save/eyJhbGciOiJSUzI1NiJ9")).toBe(true);
      expect(isSafeGoogleWalletUrl("http://pay.google.com/gp/v/save/abc")).toBe(false);
      expect(isSafeGoogleWalletUrl("https://pay.google.com.evil.example/gp/v/save/abc")).toBe(false);
      expect(isSafeGoogleWalletUrl("https://pay.google.com/other/path")).toBe(false);
      expect(isSafeGoogleWalletUrl("javascript:alert(1)")).toBe(false);
      expect(isSafeGoogleWalletUrl("https://user:pass@pay.google.com/gp/v/save/abc")).toBe(false);
    });

    it("preserves hash fragments when appending query parameters", () => {
      expect(
        appendQueryParams("/uploads/issue.pdf#page=2", { download: "1", tracked: "1" }),
      ).toBe("/uploads/issue.pdf?download=1&tracked=1#page=2");
    });
  });

  describe("FE-04: CSV formula injection neutralization", () => {
    it("prefixes formula trigger characters with a single quote and escapes quotes", () => {
      expect(escapeCsvCell("=CMD|' /C calc'!A0")).toBe("\"'=CMD|' /C calc'!A0\"");
      expect(escapeCsvCell("+1+1")).toBe("\"'+1+1\"");
      expect(escapeCsvCell("-1+1")).toBe("\"'-1+1\"");
      expect(escapeCsvCell("@SUM(A1:A2)")).toBe("\"'@SUM(A1:A2)\"");
      expect(escapeCsvCell("\t=1")).toBe("\"'\t=1\"");
      expect(escapeCsvCell("\r=1")).toBe("\"'\r=1\"");
      expect(escapeCsvCell("\n=1")).toBe("\"'\n=1\"");
      expect(escapeCsvCell("normal \"value\"")).toBe("\"normal \"\"value\"\"\"");
      expect(buildCsvDocument([["=1+1", "ok"]])).toBe("\"'=1+1\",\"ok\"");
    });
  });

  describe("FE-13: JSON-LD script escaping in RootLayout", () => {
    it("escapes < as \\u003c in layout.tsx JSON-LD serialization", () => {
      const source = fs.readFileSync(
        path.join(process.cwd(), "src/app/layout.tsx"),
        "utf8",
      );
      expect(source).toContain('replace(/</g, "\\\\u003c")');
    });
  });

  describe("FE-14: ContentCard does not link to unimplemented /duyurular/[slug]", () => {
    it("omits broken /duyurular link for announcements", () => {
      const item: PublicContent = {
        id: "00000000-0000-4000-8000-000000000002",
        title: "Test Duyurusu",
        slug: "test-duyurusu",
        kind: "announcement",
        status: "published",
        displayStatus: "published",
        revision: 1,
        excerpt: "Özet",
        description: null,
        body: "İçerik",
        categoryId: null,
        location: null,
        locationType: "physical",
        organizer: null,
        startsAt: null,
        endsAt: null,
        publishAt: new Date("2026-01-01T00:00:00Z"),
        unpublishAt: null,
        createdAt: new Date("2026-01-01T00:00:00Z"),
        capacity: null,
        maxTeamSize: 0,
        mediaId: null,
        formId: null,
        eventId: null,
        ctaUrl: null,
        ctaLabel: null,
        seo: {},
        featuredPosition: null,
        applicationUrl: null,
        image: null,
      };
      const html = renderToStaticMarkup(
        createElement(ContentCard, { item, type: "announcement" }),
      );
      expect(html).not.toContain("/duyurular/");
    });
  });

  describe("FE-17: Public Google Wallet action uses public CSRF endpoint", () => {
    it("fetches CSRF from /api/forms/csrf instead of /api/admin/csrf", () => {
      const source = fs.readFileSync(
        path.join(process.cwd(), "src/modules/wallet/ui/google-action.tsx"),
        "utf8",
      );
      expect(source).toContain("/api/forms/csrf");
      expect(source).not.toContain("/api/admin/csrf");
    });
  });
});
