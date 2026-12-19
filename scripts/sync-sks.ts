import { syncSksMembers } from "../src/modules/community/application/sks-sync.ts";
import { closeDatabase } from "../src/lib/database/client.ts";

function sanitizeErrorSummary(error: unknown): string {
  if (!error || typeof error !== "object") {
    return "bilinmeyen hata";
  }
  const e = error as { name?: unknown; code?: unknown; cause?: { code?: unknown } };
  const code =
    typeof e.code === "string"
      ? e.code
      : typeof e.cause?.code === "string"
        ? e.cause.code
        : undefined;
  const name = typeof e.name === "string" ? e.name : "Error";
  return code ? `${name} (${code})` : name;
}

try {
  console.log("BUÜ SKS Topluluk Üye Listesi senkronizasyonu başlatılıyor...");
  const res = await syncSksMembers();
  console.log(
    `Senkronizasyon tamamlandı (${res.source === "live" ? "Canlı SKS bağlantısı" : "Yerel snapshot yedeği"}): ${res.totalParsed} üye bulundu, ${res.insertedOrUpdated} kayıt güncellendi/eklendi.`,
  );
} catch (error) {
  // Ham Drizzle/SQL hataları üye PII parametreleri içerebileceğinden yalnızca hata sınıfı/kodu yazılır.
  console.error(
    `SKS Senkronizasyonu başarısız (${sanitizeErrorSummary(error)}). Yapılandırma, ağ ve veritabanı durumunu kontrol edin; ham hata ayrıntıları gizlendi.`,
  );
  process.exitCode = 1;
} finally {
  await closeDatabase();
}
