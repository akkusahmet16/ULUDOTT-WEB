import { execFileSync } from "node:child_process";
import { lstat, readFile } from "node:fs/promises";

const files = execFileSync("git", [
  "ls-files",
  "-z",
  "--cached",
  "--others",
  "--exclude-standard",
])
  .toString()
  .split("\0")
  .filter(Boolean);

const ENV_SECRET_NAME_RE =
  /^(AUTH_ENCRYPTION_KEY|OBJECT_STORAGE_SECRET_KEY|LOCAL_POSTGRES_PASSWORD|TURNSTILE_SECRET_KEY|ORIGIN_SHARED_SECRET|BUU_SKS_USERNAME|BUU_SKS_PASSWORD|GOOGLE_WALLET_PRIVATE_KEY|GOOGLE_WALLET_CLIENT_EMAIL|GOOGLE_OAUTH_CLIENT_SECRET|GOOGLE_CLIENT_SECRET|SESSION_SECRET)$/;

const envValues: string[] = [];
for (const [k, v] of Object.entries(process.env)) {
  if (!v || v.startsWith("replace-")) continue;
  if (ENV_SECRET_NAME_RE.test(k) && v.length >= 12) {
    envValues.push(v);
  }
  if (/^(DATABASE_URL|SOZLUK_DATABASE_URL)$/.test(k)) {
    try {
      const parsed = new URL(v);
      const pw = decodeURIComponent(parsed.password || "");
      if (pw.length >= 8 && !pw.startsWith("replace-")) {
        envValues.push(pw);
      }
    } catch {
      // Ignore non-URL placeholder values in env
    }
  }
}

const SKIP_PATTERN_FILES = new Set([
  ".env.example",
  "pnpm-lock.yaml",
  "scripts/check-secrets.ts",
  "scripts/check-wallet-package.ts",
]);

const TEXT_SCAN_EXT_RE =
  /\.(ts|tsx|js|jsx|mjs|cjs|json|sh|yml|yaml|toml|env|txt|md)$/i;

const PRIVATE_KEY_RE =
  /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----\s+[A-Za-z0-9+/=]{32}/;

const ENV_FALLBACK_RE =
  /(?:BUU_SKS_(?:USERNAME|PASSWORD)|GOOGLE_WALLET_(?:PRIVATE_KEY|CLIENT_EMAIL|ISSUER_ID|CREDENTIALS_FILE)|AUTH_ENCRYPTION_KEY|OBJECT_STORAGE_SECRET_KEY|LOCAL_POSTGRES_PASSWORD|TURNSTILE_SECRET_KEY|ORIGIN_SHARED_SECRET|GOOGLE_(?:OAUTH_)?CLIENT_SECRET|SESSION_SECRET)[^\n;]{0,80}(?:\?\?|\|\|)\s*["'`](?!replace-|disabled)([^"'`\n]{4,})["'`]/;

const LITERAL_SECRET_FALLBACK_RE =
  /(?:password|passwd|secret|privateKey|apiKey)\s*(?:=|:)[^\n;]{0,60}process\.env\.[A-Z0-9_]+[^\n;]{0,30}(?:\?\?|\|\|)\s*["'`](?!replace-)([^"'`\n]{4,})["'`]/i;

const API_TOKEN_RE =
  /\b(?:gh[pousr]_[A-Za-z0-9_]{36,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z\-_]{35}|xox[baprs]-[0-9A-Za-z-]{10,})\b/;

let hits = 0;
let forbidden = 0;
let readErrors = 0;
const findings: Array<{ file: string; rule: string }> = [];

for (const file of new Set(files)) {
  const prohibited =
    file !== ".env.example" &&
    (/(^|\/)(Wallet secrets|Media)\//.test(file) ||
      /(^|\/)\.env(?:\.|$)|\.(pem|key|p12|pfx|pkpass)$/i.test(file));
  if (prohibited) {
    forbidden++;
    findings.push({ file, rule: "forbidden-file" });
    continue;
  }

  let stat;
  try {
    stat = await lstat(file);
  } catch {
    readErrors++;
    findings.push({ file, rule: "stat-error" });
    continue;
  }
  if (!stat.isFile()) continue;

  let content: Buffer;
  try {
    content = await readFile(file);
  } catch {
    readErrors++;
    findings.push({ file, rule: "read-error" });
    continue;
  }

  if (envValues.some((v) => content.includes(Buffer.from(v)))) {
    hits++;
    findings.push({ file, rule: "env-secret-value" });
    continue;
  }

  if (SKIP_PATTERN_FILES.has(file) || !TEXT_SCAN_EXT_RE.test(file)) {
    continue;
  }

  const normalized = content.toString("utf8").replace(/\\+(?:n|r)/g, "\n");
  if (PRIVATE_KEY_RE.test(normalized)) {
    hits++;
    findings.push({ file, rule: "private-key-block" });
  } else if (ENV_FALLBACK_RE.test(normalized)) {
    hits++;
    findings.push({ file, rule: "env-credential-fallback" });
  } else if (
    /\.(ts|tsx|js|jsx|mjs|cjs)$/i.test(file) &&
    LITERAL_SECRET_FALLBACK_RE.test(normalized)
  ) {
    hits++;
    findings.push({ file, rule: "literal-secret-fallback" });
  } else if (API_TOKEN_RE.test(normalized)) {
    hits++;
    findings.push({ file, rule: "api-token-pattern" });
  }
}

console.log(
  JSON.stringify({
    files: new Set(files).size,
    secretHits: hits,
    forbiddenFiles: forbidden,
    readErrors,
    findings,
  }),
);
if (hits || forbidden || readErrors) process.exitCode = 1;
