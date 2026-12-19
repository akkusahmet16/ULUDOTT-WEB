/**
 * Client-safe URL and media source sanitization helpers.
 * Disallows javascript:, vbscript:, arbitrary data:, blob:, file:,
 * control characters, embedded credentials, and protocol-relative bypasses.
 */

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const SCHEME_PREFIX_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const YOUTUBE_ID_RE = /^[a-zA-Z0-9_-]{11}$/;

const LEGACY_DEGREE_MAPPINGS: readonly [string, string][] = [
  ["tasarim-girdileri/06-oyunlar/ulujam26-1-oyun", "/community/06-oyunlar/derece/ulujam26-1-oyun-lostpieces.webp"],
  ["lostpieces", "/community/06-oyunlar/derece/ulujam26-1-oyun-lostpieces.webp"],
  ["tasarim-girdileri/06-oyunlar/ulujam26-2-oyun", "/community/06-oyunlar/derece/ulujam26-2-oyun-lostchildsoul.webp"],
  ["lostchildsoul", "/community/06-oyunlar/derece/ulujam26-2-oyun-lostchildsoul.webp"],
  ["tasarim-girdileri/06-oyunlar/ulujam26-3-oyun", "/community/06-oyunlar/derece/ulujam26-3-oyun-projectsw.webp"],
  ["projectsw", "/community/06-oyunlar/derece/ulujam26-3-oyun-projectsw.webp"],
];

function stripControlAndTrim(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) return null;
  return trimmed;
}

function hasDisallowedSchemeBeforeDelimiter(value: string): boolean {
  const delimiterIndex = value.search(/[/?#]/);
  const head = delimiterIndex === -1 ? value : value.slice(0, delimiterIndex + 1);
  if (!SCHEME_PREFIX_RE.test(head)) return false;
  return true;
}

/**
 * Sanitizes image/media `src` paths for `<Image />` and `<img>`.
 * Allows only `https:`, `http:`, and single-slash root-relative paths.
 * Rejects `javascript:`, `vbscript:`, `data:`, `blob:`, `file:`, and
 * arbitrary protocol-relative (`//...`) URLs.
 */
export function sanitizeMediaSrc(
  src: string | null | undefined,
  fallback = "",
): string {
  if (!src || typeof src !== "string") return fallback;
  let s = stripControlAndTrim(src);
  if (!s) return fallback;

  // Backslash bypass guard
  if (s.includes("\\")) {
    return fallback;
  }

  // Check absolute web URLs before legacy substring checks so malicious URLs cannot slip through
  if (hasDisallowedSchemeBeforeDelimiter(s)) {
    try {
      const parsed = new URL(s);
      if (
        (parsed.protocol !== "https:" && parsed.protocol !== "http:") ||
        parsed.username ||
        parsed.password
      ) {
        return fallback;
      }
      return parsed.href;
    } catch {
      return fallback;
    }
  }

  // Reject protocol-relative URLs unless they reference the local intake folder
  if (/^\/+tasarim-girdileri\//.test(s)) {
    s = s.replace(/^\/+tasarim-girdileri\//, "/tasarim-girdileri/");
  } else if (s.startsWith("//")) {
    return fallback;
  }

  // Map known legacy game cover filenames to public web paths
  for (const [needle, target] of LEGACY_DEGREE_MAPPINGS) {
    if (s.includes(needle)) {
      return target;
    }
  }

  // Map remaining local intake paths to public web paths
  if (s.startsWith("/tasarim-girdileri/")) {
    s = s.replace(/^\/tasarim-girdileri\//, "/community/");
  } else if (s.startsWith("tasarim-girdileri/")) {
    s = "/" + s.replace(/^tasarim-girdileri\//, "community/");
  }

  // Ensure root slash for relative path
  if (!s.startsWith("/")) {
    s = "/" + s;
  }

  if (s.startsWith("//")) {
    return fallback;
  }

  return s;
}

/**
 * Sanitizes `<a href>` / `<Link href>` values.
 * Allows only `https:`, `http:`, and single-slash root-relative paths (`/path`).
 * Rejects `javascript:`, `vbscript:`, `data:`, `blob:`, `file:`, protocol-relative
 * `//...`, backslash bypasses, and embedded credentials.
 */
export function sanitizeHref(raw: string | null | undefined): string | null {
  if (!raw || typeof raw !== "string") return null;
  const s = stripControlAndTrim(raw);
  if (!s) return null;

  // Reject protocol-relative URLs and backslash tricks
  if (s.startsWith("//") || s.includes("\\")) {
    return null;
  }

  if (s.startsWith("/")) {
    return s;
  }

  if (hasDisallowedSchemeBeforeDelimiter(s)) {
    try {
      const parsed = new URL(s);
      if (
        (parsed.protocol !== "https:" && parsed.protocol !== "http:") ||
        parsed.username ||
        parsed.password
      ) {
        return null;
      }
      return parsed.href;
    } catch {
      return null;
    }
  }

  return null;
}

/**
 * Strictly validates that a URL is an HTTPS Google Wallet save link.
 */
export function isSafeGoogleWalletUrl(raw: unknown): raw is string {
  if (typeof raw !== "string") return false;
  const s = stripControlAndTrim(raw);
  if (!s || s.includes("\\")) return false;
  try {
    const parsed = new URL(s);
    return (
      parsed.protocol === "https:" &&
      parsed.hostname.toLowerCase() === "pay.google.com" &&
      parsed.pathname.startsWith("/gp/v/save/") &&
      !parsed.username &&
      !parsed.password
    );
  } catch {
    return false;
  }
}

/**
 * Extracts a validated 11-character YouTube video ID from a bare ID or a
 * YouTube URL (`youtube.com`, `*.youtube.com`, `youtu.be`).
 */
export function extractYouTubeVideoId(value?: string | null): string | null {
  if (!value || typeof value !== "string") return null;
  const trimmed = stripControlAndTrim(value);
  if (!trimmed) return null;
  if (YOUTUBE_ID_RE.test(trimmed)) return trimmed;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    if (url.username || url.password) return null;
    const host = url.hostname.toLowerCase();
    const isYouTubeHost =
      host === "youtube.com" || host.endsWith(".youtube.com");
    const parts = url.pathname.split("/").filter(Boolean);
    const id =
      host === "youtu.be" && parts.length === 1
        ? parts[0]
        : isYouTubeHost && url.pathname === "/watch"
          ? url.searchParams.get("v")
          : isYouTubeHost &&
              parts.length === 2 &&
              ["embed", "shorts", "live"].includes(parts[0])
            ? parts[1]
            : null;
    return id && YOUTUBE_ID_RE.test(id) ? id : null;
  } catch {
    return null;
  }
}

/**
 * Safely appends query parameters to a relative or absolute URL while
 * preserving any existing `#fragment` after the query string.
 */
export function appendQueryParams(
  rawUrl: string,
  params: Record<string, string>,
): string {
  const hashIndex = rawUrl.indexOf("#");
  const withoutHash = hashIndex === -1 ? rawUrl : rawUrl.slice(0, hashIndex);
  const hash = hashIndex === -1 ? "" : rawUrl.slice(hashIndex);
  const queryIndex = withoutHash.indexOf("?");
  const base = queryIndex === -1 ? withoutHash : withoutHash.slice(0, queryIndex);
  const search = new URLSearchParams(
    queryIndex === -1 ? "" : withoutHash.slice(queryIndex + 1),
  );
  for (const [key, value] of Object.entries(params)) {
    search.set(key, value);
  }
  const qs = search.toString();
  return qs ? `${base}?${qs}${hash}` : `${base}${hash}`;
}
