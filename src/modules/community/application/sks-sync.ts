import "server-only";
import { and, eq, notInArray } from "drizzle-orm";
import { withTransaction } from "../../../lib/database/transaction.ts";
import {
  communityMembers,
  memberCardGrants,
} from "../../../db/schema/community.ts";

export interface SksMemberRecord {
  fullName: string;
  normalizedName: string;
  facultyDepartment: string;
  email: string;
  registrationDate: string;
}

export interface SyncSksResult {
  totalParsed: number;
  insertedOrUpdated: number;
  deactivated: number;
  source: "live";
}

function decodeEntities(str: string): string {
  return str
    .replace(/&#x([0-9A-Fa-f]+);/g, (_, code) =>
      String.fromCharCode(parseInt(code, 16)),
    )
    .replace(/&#([0-9]+);/g, (_, code) =>
      String.fromCharCode(parseInt(code, 10)),
    )
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    .trim();
}

export function normalizeMemberName(name: string): string {
  return name
    .toLocaleLowerCase("tr-TR")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export async function fetchSksRoster(
  username = process.env.BUU_SKS_USERNAME,
  password = process.env.BUU_SKS_PASSWORD,
  periodId = process.env.BUU_SKS_PERIOD_ID ?? "1245",
): Promise<{ parsedMembers: SksMemberRecord[]; skippedRows: number }> {
  if (!username?.trim() || !password) {
    throw new Error(
      "SKS_CREDENTIALS_MISSING: BUU_SKS_USERNAME and BUU_SKS_PASSWORD must be configured",
    );
  }
  const cookieJar = new Map<string, string>();

  function updateCookies(res: Response) {
    const raw = res.headers.getSetCookie();
    for (const c of raw) {
      const parts = c.split(";")[0].split("=");
      cookieJar.set(parts[0].trim(), parts.slice(1).join("=").trim());
    }
  }

  function getCookieHeader(): string {
    return Array.from(cookieJar.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join("; ");
  }

  const userAgent =
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

  const initialRes = await fetch("https://topluluk-etkinlik.uludag.edu.tr/", {
    headers: { "User-Agent": userAgent },
    signal: AbortSignal.timeout(12000),
  });
  updateCookies(initialRes);
  const initialHtml = await initialRes.text();
  const tokenMatch = initialHtml.match(
    /name="__RequestVerificationToken" type="hidden" value="([^"]+)"/,
  );
  if (!tokenMatch) {
    throw new Error("SKS_ANTIFORGERY_TOKEN_NOT_FOUND");
  }

  const token = tokenMatch[1];
  const loginBody = new URLSearchParams({
    returnUrl: "",
    UserName: username,
    Password: password,
    __RequestVerificationToken: token,
  });

  const loginRes = await fetch(
    "https://topluluk-etkinlik.uludag.edu.tr/Account/Login",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "User-Agent": userAgent,
        Cookie: getCookieHeader(),
        Referer: "https://topluluk-etkinlik.uludag.edu.tr/",
      },
      body: loginBody.toString(),
      redirect: "manual",
      signal: AbortSignal.timeout(12000),
    },
  );
  updateCookies(loginRes);

  const loginLocation = loginRes.headers.get("location") ?? "";
  if (loginRes.status !== 302 || !loginLocation.includes("/Ogrenci")) {
    throw new Error("SKS_LOGIN_FAILED_HTTP_" + loginRes.status);
  }

  const uyelerRes = await fetch(
    `https://topluluk-etkinlik.uludag.edu.tr/Ogrenci/Uyeler?toplulukDonemId=${encodeURIComponent(periodId)}`,
    {
      headers: {
        "User-Agent": userAgent,
        Cookie: getCookieHeader(),
        Referer: "https://topluluk-etkinlik.uludag.edu.tr/Ogrenci/Index",
      },
      signal: AbortSignal.timeout(12000),
    },
  );

  if (!uyelerRes.ok) {
    throw new Error("SKS_UYELER_FAILED_HTTP_" + uyelerRes.status);
  }

  const uyelerHtml = await uyelerRes.text();
  const table =
    uyelerHtml.match(/<table[^>]*id="myTable"[^>]*>([\s\S]*?)<\/table>/i)?.[1] ||
    "";
  const tbody = table.match(/<tbody[^>]*>([\s\S]*?)<\/tbody>/i)?.[1] || table;
  const rows = [...tbody.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)];

  const parsedMembers: SksMemberRecord[] = [];
  let skippedRows = 0;
  for (const row of rows) {
    const cells = [...row[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map(
      (m) => decodeEntities(m[1].replace(/<[^>]+>/g, "").trim()),
    );
    if (cells.length === 0) continue; // header row with <th> only
    // Cells: [0: Aday, 1: Adı Soyadı, 2: Fakülte/Bölüm, 3: Email, 4: Kayıt Tarihi]
    if (cells.length >= 5 && cells[1] && cells[3]) {
      const email = cells[3].toLowerCase().trim();
      const fullName = cells[1].trim();
      if (email.includes("@")) {
        parsedMembers.push({
          fullName,
          normalizedName: normalizeMemberName(fullName),
          facultyDepartment: cells[2] || "",
          email,
          registrationDate: cells[4] || "",
        });
      } else {
        skippedRows++;
      }
    } else {
      skippedRows++;
    }
  }

  return { parsedMembers, skippedRows };
}

export async function syncSksMembers(
  username?: string,
  password?: string,
  periodId?: string,
): Promise<SyncSksResult> {
  const { parsedMembers: members, skippedRows } = await fetchSksRoster(
    username,
    password,
    periodId,
  );

  if (members.length === 0) {
    return {
      totalParsed: 0,
      insertedOrUpdated: 0,
      deactivated: 0,
      source: "live",
    };
  }

  const syncPeriod = process.env.BUU_SKS_PERIOD_LABEL?.trim() || "2026 - 2027";
  const activeEmails = [...new Set(members.map((m) => m.email.toLowerCase()))];

  let count = 0;
  let deactivated = 0;
  await withTransaction(async (tx) => {
    for (const m of members) {
      await tx
        .insert(communityMembers)
        .values({
          fullName: m.fullName,
          normalizedName: m.normalizedName,
          email: m.email.toLowerCase(),
          facultyDepartment: m.facultyDepartment,
          registrationDate: m.registrationDate,
          period: syncPeriod,
          role: "member",
          status: "active",
          lastSyncedAt: new Date(),
        })
        .onConflictDoUpdate({
          target: communityMembers.email,
          set: {
            fullName: m.fullName,
            normalizedName: m.normalizedName,
            facultyDepartment: m.facultyDepartment,
            registrationDate: m.registrationDate,
            period: syncPeriod,
            lastSyncedAt: new Date(),
            // Preserve local revocation status: never reset revoked members back to active automatically.
          },
        });
      count++;
    }

    if (skippedRows === 0) {
      const revokedRows = await tx
        .update(communityMembers)
        .set({ status: "revoked", lastSyncedAt: new Date() })
        .where(
          and(
            eq(communityMembers.period, syncPeriod),
            eq(communityMembers.status, "active"),
            notInArray(communityMembers.email, activeEmails),
          ),
        )
        .returning({ id: communityMembers.id });

      deactivated = revokedRows.length;
      for (const row of revokedRows) {
        await tx
          .update(memberCardGrants)
          .set({ status: "revoked" })
          .where(
            and(
              eq(memberCardGrants.memberId, row.id),
              eq(memberCardGrants.status, "active"),
            ),
          );
      }
    } else {
      console.warn(
        `[sks-sync] ${skippedRows} satır ayrıştırılamadı; kısmi liste riski nedeniyle otomatik iptal atlandı.`,
      );
    }
  });

  return {
    totalParsed: members.length,
    insertedOrUpdated: count,
    deactivated,
    source: "live",
  };
}

export type StudentSksVerificationResult =
  | {
      status: "VERIFIED";
      fullName: string;
      email: string;
    }
  | {
      status: "INVALID_CREDENTIALS" | "NOT_MEMBER" | "SKS_UNAVAILABLE";
    };

/**
 * Verifies a single student directly against BUU SKS using their own student number
 * and otomasyon password. Credentials are kept strictly in memory for the single
 * login request and never persisted or logged.
 */
export async function verifyStudentViaSks(
  studentNumber: string,
  password: string,
): Promise<StudentSksVerificationResult> {
  const cookieJar = new Map<string, string>();
  const updateCookies = (res: Response) => {
    for (const c of res.headers.getSetCookie()) {
      const parts = c.split(";")[0].split("=");
      cookieJar.set(parts[0].trim(), parts.slice(1).join("=").trim());
    }
  };
  const getCookieHeader = () =>
    Array.from(cookieJar.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join("; ");

  const userAgent =
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

  try {
    const initialRes = await fetch("https://topluluk-etkinlik.uludag.edu.tr/", {
      headers: { "User-Agent": userAgent },
      signal: AbortSignal.timeout(12000),
    });
    updateCookies(initialRes);
    const initialHtml = await initialRes.text();
    const tokenMatch = initialHtml.match(
      /name="__RequestVerificationToken" type="hidden" value="([^"]+)"/,
    );
    if (!tokenMatch) {
      return { status: "SKS_UNAVAILABLE" };
    }

    const loginBody = new URLSearchParams({
      returnUrl: "",
      UserName: studentNumber.trim(),
      Password: password,
      __RequestVerificationToken: tokenMatch[1],
    });

    const loginRes = await fetch(
      "https://topluluk-etkinlik.uludag.edu.tr/Account/Login",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          "User-Agent": userAgent,
          Cookie: getCookieHeader(),
          Referer: "https://topluluk-etkinlik.uludag.edu.tr/",
        },
        body: loginBody.toString(),
        redirect: "manual",
        signal: AbortSignal.timeout(12000),
      },
    );
    updateCookies(loginRes);

    const location = loginRes.headers.get("location") ?? "";
    if (loginRes.status !== 302 || !location.includes("/Ogrenci")) {
      return { status: "INVALID_CREDENTIALS" };
    }

    const indexRes = await fetch(
      "https://topluluk-etkinlik.uludag.edu.tr/Ogrenci/Index",
      {
        headers: {
          "User-Agent": userAgent,
          Cookie: getCookieHeader(),
          Referer: "https://topluluk-etkinlik.uludag.edu.tr/",
        },
        signal: AbortSignal.timeout(12000),
      },
    );
    if (!indexRes.ok) {
      return { status: "SKS_UNAVAILABLE" };
    }

    const indexHtml = await indexRes.text();
    const expectedPeriod = normalizeMemberName(
      process.env.BUU_SKS_PERIOD_LABEL?.trim() || "",
    ).replace(/ı/g, "i");
    const rows = [...indexHtml.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)];
    const isApprovedMember = rows.some((row) => {
      const cells = [...row[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map(
        (m) =>
          normalizeMemberName(
            decodeEntities(m[1].replace(/<[^>]+>/g, " ")),
          ).replace(/ı/g, "i"),
      );
      if (cells.length === 0) return false;
      const normalizedRow = cells.join(" ");
      if (!normalizedRow.includes("dijital oyun tasarim toplulugu")) {
        return false;
      }
      if (expectedPeriod && !normalizedRow.includes(expectedPeriod)) {
        return false;
      }
      const hasNegativeStatus =
        /\b(onay bekliyor|bekliyor|reddedildi|iptal|pasif|ayrildi|silindi|cikarildi|istifa)\b/.test(
          normalizedRow,
        );
      if (hasNegativeStatus) return false;
      return /\b(onaylandi|aktif|onayli)\b/.test(normalizedRow);
    });

    if (!isApprovedMember) {
      return { status: "NOT_MEMBER" };
    }

    const sidebarNameMatch = indexHtml.match(
      /<div[^>]*class="[^"]*info[^"]*"[^>]*>[\s\S]*?<a[^>]*>([\s\S]*?)<\/a>/i,
    );
    const extractedName = sidebarNameMatch
      ? decodeEntities(sidebarNameMatch[1].replace(/<[^>]+>/g, " "))
      : "";
    const cleanStudentId = studentNumber.trim();
    const fullName =
      extractedName && !/t[ıi]klay[ıi]n[ıi]z/i.test(extractedName)
        ? extractedName
        : cleanStudentId;

    let email: string | null = null;
    try {
      const profileRes = await fetch(
        "https://topluluk-etkinlik.uludag.edu.tr/Ogrenci/BilgilerimiDuzenle",
        {
          headers: {
            "User-Agent": userAgent,
            Cookie: getCookieHeader(),
            Referer: "https://topluluk-etkinlik.uludag.edu.tr/Ogrenci/Index",
          },
          signal: AbortSignal.timeout(8000),
        },
      );
      if (profileRes.ok) {
        const profileHtml = await profileRes.text();
        const emailMatch = profileHtml.match(
          /name="Email"[^>]*value="([^"]+)"/i,
        );
        const parsedEmail = emailMatch?.[1]
          ? decodeEntities(emailMatch[1]).trim().toLowerCase()
          : "";
        if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(parsedEmail)) {
          email = parsedEmail;
        }
      }
    } catch {
      return { status: "SKS_UNAVAILABLE" };
    }

    if (!email) {
      return { status: "SKS_UNAVAILABLE" };
    }

    return {
      status: "VERIFIED",
      fullName,
      email,
    };
  } catch {
    return { status: "SKS_UNAVAILABLE" };
  }
}
