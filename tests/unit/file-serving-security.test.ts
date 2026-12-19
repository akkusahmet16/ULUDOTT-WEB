import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, mkdir, writeFile, symlink, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GET as uploadsGET, HEAD as uploadsHEAD } from "../../src/app/uploads/[...path]/route";
import { GET as vendorGET } from "../../src/app/vendor/[...path]/route";
import { GET as fanzinAdminGET } from "../../src/app/api/admin/fanzin/[id]/route";
import { sanitizeMediaSrc } from "../../src/modules/media/domain/sanitize-src";

describe("File serving and media security regressions", () => {
  let originalCwd: string;
  let tempDir: string;

  beforeEach(async () => {
    originalCwd = process.cwd();
    tempDir = await mkdtemp(join(tmpdir(), "uludott-serving-sec-"));
    await mkdir(join(tempDir, "public", "uploads", "fanzin"), { recursive: true });
    await mkdir(join(tempDir, "public", "vendor", "pdfjs"), { recursive: true });
    await writeFile(join(tempDir, "secret.txt"), "TOP_SECRET");
    await writeFile(join(tempDir, "public", "uploads", "fanzin", "sample.txt"), "0123456789");
    await writeFile(join(tempDir, "public", "uploads", "fanzin", "vector.svg"), "<svg/>");
    await writeFile(join(tempDir, "public", "uploads", "fanzin", "archive.bin"), "binary");
    await writeFile(join(tempDir, "public", "uploads", "fanzin", ".hidden.txt"), "hidden");
    await writeFile(join(tempDir, "public", "vendor", "pdfjs", "lib.js"), "console.log(1);");
    await writeFile(join(tempDir, "public", "vendor", "pdfjs", "raw.bin"), "binary");
    await symlink(
      join(tempDir, "secret.txt"),
      join(tempDir, "public", "uploads", "fanzin", "link.txt"),
    );
    await symlink(
      join(tempDir, "secret.txt"),
      join(tempDir, "public", "vendor", "pdfjs", "link.js"),
    );
    process.chdir(tempDir);
  });

  afterEach(async () => {
    process.chdir(originalCwd);
    await rm(tempDir, { recursive: true, force: true });
  });

  it("uploads route rejects traversal, double-encoded segments, dotfiles, symlinks, and unknown extensions", async () => {
    const blockedCases = [
      ["..", "..", "secret.txt"],
      ["%2e%2e", "%2e%2e", "secret.txt"],
      ["%252e%252e", "secret.txt"],
      ["fanzin", "a/b.txt"],
      ["fanzin", "a\\b.txt"],
      ["fanzin", ".hidden.txt"],
      ["fanzin", "link.txt"],
      ["fanzin", "archive.bin"],
    ];

    for (const segments of blockedCases) {
      const res = await uploadsGET(new Request("http://localhost/uploads/test"), {
        params: Promise.resolve({ path: segments }),
      });
      expect(res.status).toBe(404);
    }
  });

  it("uploads route serves SVG as sandboxed attachment with nosniff on GET and HEAD", async () => {
    const getRes = await uploadsGET(new Request("http://localhost/uploads/fanzin/vector.svg"), {
      params: Promise.resolve({ path: ["fanzin", "vector.svg"] }),
    });
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get("content-security-policy")).toBe("sandbox");
    expect(getRes.headers.get("content-disposition")).toContain("attachment");
    expect(getRes.headers.get("x-content-type-options")).toBe("nosniff");

    const headRes = await uploadsHEAD(new Request("http://localhost/uploads/fanzin/vector.svg"), {
      params: Promise.resolve({ path: ["fanzin", "vector.svg"] }),
    });
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get("content-security-policy")).toBe("sandbox");
    expect(headRes.headers.get("content-disposition")).toContain("attachment");
  });

  it("uploads route implements RFC 9110 Range parsing accurately", async () => {
    const callRange = (range: string) =>
      uploadsGET(
        new Request("http://localhost/uploads/fanzin/sample.txt", {
          headers: { range },
        }),
        { params: Promise.resolve({ path: ["fanzin", "sample.txt"] }) },
      );

    // Normal range
    const r1 = await callRange("bytes=0-3");
    expect(r1.status).toBe(206);
    expect(r1.headers.get("content-range")).toBe("bytes 0-3/10");
    expect(await r1.text()).toBe("0123");

    // Suffix range
    const r2 = await callRange("bytes=-4");
    expect(r2.status).toBe(206);
    expect(r2.headers.get("content-range")).toBe("bytes 6-9/10");
    expect(await r2.text()).toBe("6789");

    // Clamped end
    const r3 = await callRange("bytes=7-999");
    expect(r3.status).toBe(206);
    expect(r3.headers.get("content-range")).toBe("bytes 7-9/10");
    expect(await r3.text()).toBe("789");

    // Unsatisfiable / invalid ranges
    for (const badRange of [
      "bytes=10-12",
      "bytes=5-2",
      "bytes=-0",
      "bytes=-",
      "bytes=0-1,2-3",
      "bytes=abc-def",
    ]) {
      const res = await callRange(badRange);
      expect(res.status).toBe(416);
      expect(res.headers.get("content-range")).toBe("bytes */10");
    }
  });

  it("vendor route rejects traversal, symlinks, and unknown extensions while serving allowlisted JS", async () => {
    for (const segments of [
      ["..", "..", "secret.txt"],
      ["%2e%2e", "secret.txt"],
      ["pdfjs", "link.js"],
      ["pdfjs", "raw.bin"],
      ["pdfjs", ".hidden.js"],
    ]) {
      const res = await vendorGET(new Request("http://localhost/vendor/test"), {
        params: Promise.resolve({ path: segments }),
      });
      expect(res.status).toBe(404);
    }

    const ok = await vendorGET(new Request("http://localhost/vendor/pdfjs/lib.js"), {
      params: Promise.resolve({ path: ["pdfjs", "lib.js"] }),
    });
    expect(ok.status).toBe(200);
    expect(ok.headers.get("content-type")).toBe("application/javascript");
    expect(ok.headers.get("x-content-type-options")).toBe("nosniff");
  });

  it("GET /api/admin/fanzin/[id] rejects unauthenticated callers", async () => {
    const res = await fanzinAdminGET(
      new Request("http://localhost/api/admin/fanzin/some-issue-id"),
      { params: Promise.resolve({ id: "some-issue-id" }) },
    );
    expect(res.status).toBe(401);
  });

  it("sanitizeMediaSrc blocks dangerous schemes and avoids substring hijacking", () => {
    expect(sanitizeMediaSrc("javascript:alert(1)", "/fallback.webp")).toBe("/fallback.webp");
    expect(sanitizeMediaSrc("vbscript:msgbox(1)", "/fallback.webp")).toBe("/fallback.webp");
    expect(sanitizeMediaSrc("data:image/svg+xml,<svg/>", "/fallback.webp")).toBe("/fallback.webp");
    expect(sanitizeMediaSrc("https://cdn.example.com/lostpieces-review.webp")).toBe(
      "https://cdn.example.com/lostpieces-review.webp",
    );
    expect(sanitizeMediaSrc("tasarim-girdileri/06-oyunlar/ulujam26-1-oyun.webp")).toBe(
      "/community/06-oyunlar/derece/ulujam26-1-oyun-lostpieces.webp",
    );
  });
});
