import { inflateRawSync } from "node:zlib";
import { it, expect } from "vitest";
import {
  safeCell,
  serializeExport,
} from "../../src/modules/forms/application/export-submissions";
import { columnIndexToLetters } from "../../src/lib/export/xlsx-writer";

function readZipEntries(buf: Buffer): Map<string, string> {
  const entries = new Map<string, string>();
  let offset = 0;
  while (offset + 30 <= buf.length && buf.readUInt32LE(offset) === 0x04034b50) {
    const method = buf.readUInt16LE(offset + 8);
    const compressedSize = buf.readUInt32LE(offset + 18);
    const nameLen = buf.readUInt16LE(offset + 26);
    const extraLen = buf.readUInt16LE(offset + 28);
    const name = buf.subarray(offset + 30, offset + 30 + nameLen).toString("utf8");
    const dataStart = offset + 30 + nameLen + extraLen;
    const raw = buf.subarray(dataStart, dataStart + compressedSize);
    const content = method === 8 ? inflateRawSync(raw) : raw;
    entries.set(name, content.toString("utf8"));
    offset = dataStart + compressedSize;
  }
  return entries;
}

function unescapeXml(value: string): string {
  return value
    .replaceAll("&apos;", "'")
    .replaceAll("&quot;", '"')
    .replaceAll("&gt;", ">")
    .replaceAll("&lt;", "<")
    .replaceAll("&amp;", "&");
}

function parseInlineStringCells(sheetXml: string): Map<string, string> {
  const cells = new Map<string, string>();
  const re =
    /<c r="([A-Z]+\d+)" t="inlineStr"><is><t[^>]*>([\s\S]*?)<\/t><\/is><\/c>/g;
  for (const match of sheetXml.matchAll(re)) {
    cells.set(match[1], unescapeXml(match[2]));
  }
  return cells;
}

it.each([
  "=1+1",
  "+SUM(A1)",
  "-2+3",
  "@SUM(A1)",
  " \t=HYPERLINK(test)",
  "\r=1",
  "\ntext",
  "\ttext",
  "\uFEFF=1",
  "\u200B=1",
  "＝1+1",
])("formül metnini etkisizleştirir: %s", (value) => {
  expect(safeCell(value)).toBe("'" + value);
});

it("normal metin, quote ve newline korunur", () => {
  const text = 'Çağrı, "metin"\nikinci satır';
  expect(safeCell(text)).toBe(text);
});

it("columnIndexToLetters çok harfli sütunları doğru üretir", () => {
  expect(columnIndexToLetters(0)).toBe("A");
  expect(columnIndexToLetters(25)).toBe("Z");
  expect(columnIndexToLetters(26)).toBe("AA");
  expect(columnIndexToLetters(27)).toBe("AB");
  expect(columnIndexToLetters(702)).toBe("AAA");
});

it("CSV başlık/yanıt ve XLSX hücreleri güvenli string olur", async () => {
  const rows = [
    ["=başlık", "Yanıt"],
    ["=1+1", 'Çağrı, "metin"\nikinci satır'],
  ];
  const csv = await serializeExport(rows, "csv");
  expect(Buffer.from(csv).toString("utf8")).toContain('"\'=1+1"');

  const data = await serializeExport(rows, "xlsx");
  expect(data.readUInt32LE(0)).toBe(0x04034b50); // Valid ZIP local header

  const entries = readZipEntries(data);
  expect(entries.has("[Content_Types].xml")).toBe(true);
  expect(entries.has("_rels/.rels")).toBe(true);
  expect(entries.has("xl/workbook.xml")).toBe(true);
  expect(entries.has("xl/_rels/workbook.xml.rels")).toBe(true);
  expect(entries.has("xl/worksheets/sheet1.xml")).toBe(true);

  const sheetXml = entries.get("xl/worksheets/sheet1.xml")!;
  expect(sheetXml).not.toContain("<f>");
  expect(sheetXml).not.toContain("<f ");
  const cells = parseInlineStringCells(sheetXml);
  expect(cells.get("A1")).toBe("'=başlık");
  expect(cells.get("A2")).toBe("'=1+1");
  expect(cells.get("B2")).toBe(rows[1][1]);
});
