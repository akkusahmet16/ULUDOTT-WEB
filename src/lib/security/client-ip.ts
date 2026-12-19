import { isIP } from "node:net";

function parseIpCandidate(value: string | null): string | null {
  if (!value) return null;
  const candidate = value.trim();
  if (!candidate || candidate.length > 64) return null;
  return isIP(candidate) > 0 ? candidate : null;
}

/**
 * Extracts a validated client IP address from reverse-proxy headers.
 * Falls back to `"unknown"` when no valid IP header is present.
 */
export function extractClientIp(request: Request): string {
  const cfIp = parseIpCandidate(request.headers.get("cf-connecting-ip"));
  if (cfIp) return cfIp;

  const realIp = parseIpCandidate(request.headers.get("x-real-ip"));
  if (realIp) return realIp;

  const forwarded = request.headers.get("x-forwarded-for");
  if (forwarded) {
    // Prefer the rightmost hop appended by the nearest trusted reverse proxy
    // rather than the spoofable leftmost client-supplied value.
    const hops = forwarded
      .split(",")
      .map((part) => part.trim())
      .filter(Boolean);
    const rightmost = hops.at(-1) ?? null;
    const parsed = parseIpCandidate(rightmost);
    if (parsed) return parsed;
  }

  return "unknown";
}
