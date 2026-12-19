export function isSafeRelativePath(value: string): boolean {
  if (!value || /[\s\\\u0000-\u001F\u007F]/.test(value)) return false;
  return /^\/(?!\/|\\)[^\s\\]*$/.test(value);
}

export function isSafeExternalHttpsUrl(value: string): boolean {
  if (!value || /[\s\\\u0000-\u001F\u007F]/.test(value)) return false;
  try {
    const u = new URL(value);
    return (
      u.protocol === "https:" &&
      !u.username &&
      !u.password &&
      u.hostname.length > 0 &&
      !u.hostname.endsWith(".")
    );
  } catch {
    return false;
  }
}

export function isSafeLinkUrl(value: string): boolean {
  return isSafeRelativePath(value) || isSafeExternalHttpsUrl(value);
}

export function isSafeMediaUrl(value: string): boolean {
  return isSafeRelativePath(value) || isSafeExternalHttpsUrl(value);
}

/**
 * Strictly validates and normalizes an optional external URL (e.g., itch.io links).
 * Rejects dangerous schemes (javascript:, vbscript:, data:, file:, ftp:, http:),
 * userinfo credentials, whitespace, and backslashes.
 * Allows bare host/path strings (no scheme/colon) by normalizing to https://.
 */
export function normalizeOptionalHttpsUrl(value: string): string | null {
  const trimmed = value.trim();
  if (trimmed === "") return "";
  if (/[\s\\\u0000-\u001F\u007F]/.test(trimmed)) return null;
  const colonIdx = trimmed.indexOf(":");
  const slashIdx = trimmed.indexOf("/");
  let candidate = trimmed;
  if (colonIdx !== -1 && (slashIdx === -1 || colonIdx < slashIdx)) {
    // Explicit scheme present — only https:// is permitted.
    if (!/^https:\/\//i.test(trimmed)) return null;
  } else {
    // Bare domain/path without scheme — require a dot in the hostname part.
    const hostPart = slashIdx === -1 ? trimmed : trimmed.slice(0, slashIdx);
    if (!hostPart.includes(".") || hostPart.startsWith(".") || hostPart.endsWith(".")) {
      return null;
    }
    candidate = `https://${trimmed}`;
  }
  if (!isSafeExternalHttpsUrl(candidate)) return null;
  return new URL(candidate).toString();
}
