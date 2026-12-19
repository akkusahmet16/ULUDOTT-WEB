/**
 * Neutralizes CSV formula injection (CWE-1236) by prefixing cells that start
 * with `=`, `+`, `-`, `@`, tab, carriage return, or newline with a single quote,
 * then applies RFC 4180 double-quote escaping.
 */
const FORMULA_TRIGGER_RE = /^[=+\-@\t\r\n]/;

export function escapeCsvCell(value: string): string {
  const neutralized = FORMULA_TRIGGER_RE.test(value) ? `'${value}` : value;
  return `"${neutralized.replace(/"/g, '""')}"`;
}

export function buildCsvDocument(rows: readonly (readonly string[])[]): string {
  return rows.map((row) => row.map(escapeCsvCell).join(",")).join("\n");
}
