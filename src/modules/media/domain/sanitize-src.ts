/**
 * Sanitizes image and media src paths to prevent Next.js Image crashes
 * (specifically protocol-relative URLs starting with //, unrooted paths,
 * dangerous schemes, or references to raw design input folders).
 */
export function sanitizeMediaSrc(
  src: string | null | undefined,
  fallback = "",
): string {
  if (!src || typeof src !== "string") return fallback;
  let s = src.trim();
  if (!s) return fallback;

  const lower = s.toLowerCase();
  if (
    lower.startsWith("javascript:") ||
    lower.startsWith("vbscript:") ||
    lower.startsWith("data:")
  ) {
    return fallback;
  }

  // Handle protocol-relative URLs explicitly (e.g. //tasarim-girdileri/... or //img.itch.zone/...)
  if (s.startsWith("//")) {
    s = s.replace(/^\/{2,}/, "/");
  }

  // Map local design folder / raw intake paths to public web paths
  if (
    s.startsWith("tasarim-girdileri/06-oyunlar/ulujam26-1-oyun") ||
    s.startsWith("/tasarim-girdileri/06-oyunlar/ulujam26-1-oyun")
  ) {
    return "/community/06-oyunlar/derece/ulujam26-1-oyun-lostpieces.webp";
  }
  if (
    s.startsWith("tasarim-girdileri/06-oyunlar/ulujam26-2-oyun") ||
    s.startsWith("/tasarim-girdileri/06-oyunlar/ulujam26-2-oyun")
  ) {
    return "/community/06-oyunlar/derece/ulujam26-2-oyun-lostchildsoul.webp";
  }
  if (
    s.startsWith("tasarim-girdileri/06-oyunlar/ulujam26-3-oyun") ||
    s.startsWith("/tasarim-girdileri/06-oyunlar/ulujam26-3-oyun")
  ) {
    return "/community/06-oyunlar/derece/ulujam26-3-oyun-projectsw.webp";
  }
  if (
    s.startsWith("tasarim-girdileri/") ||
    s.startsWith("/tasarim-girdileri/")
  ) {
    s = s.replace(/^\/?tasarim-girdileri\//, "/community/");
  }

  // Handle absolute web URLs
  if (lower.startsWith("http://") || lower.startsWith("https://")) {
    return s;
  }

  // Ensure root slash for relative path
  if (!s.startsWith("/")) {
    s = "/" + s;
  }

  return s;
}
