"use client";
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function formRequest<T = any>(
  url: string,
  body: unknown = {},
  method: string = "POST",
): Promise<T> {
  const c = await fetch("/api/admin/csrf", { cache: "no-store" });
  if (!c.ok) throw Error("İstek doğrulanamadı");
  const cJson = await c.json().catch(() => null);
  if (!cJson || typeof cJson.csrfToken !== "string") {
    throw Error("İstek doğrulanamadı");
  }
  const r = await fetch(url, {
    method,
    headers: { "Content-Type": "application/json", "x-csrf-token": cJson.csrfToken },
    body: method === "GET" || method === "DELETE" ? undefined : JSON.stringify(body),
  });
  const isJson = r.headers.get("content-type")?.includes("application/json");
  const d = isJson ? await r.json().catch(() => null) : null;
  if (!r.ok) {
    throw Error(
      d && typeof d.error === "string"
        ? d.error
        : `İşlem tamamlanamadı (HTTP ${r.status})`,
    );
  }
  return d as T;
}
