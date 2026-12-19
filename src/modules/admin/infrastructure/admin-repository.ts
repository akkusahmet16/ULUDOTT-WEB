import "server-only";
import { eq, and, isNull, sql } from "drizzle-orm";
import type { DbTx } from "../../../lib/database/transaction.ts";
import { admins, adminRoles, adminSessions } from "../../../db/schema/admin.ts";
import { adminEventScopes, rateLimits } from "../../../db/schema/operations.ts";
import { tokenHash } from "../../../lib/auth/crypto.ts";
import { maybeCleanupExpiredRateLimits } from "../../../lib/security/rate-limit.ts";
import { PANEL_ADMIN_EMAIL } from "../domain/panel-account.ts";
export async function lockAdmin(tx: DbTx, email: string) {
  return (
    await tx.select().from(admins).where(eq(admins.email, email)).for("update")
  )[0];
}
export async function actorFor(tx: DbTx, id: string) {
  const [account] = await tx
    .select({ email: admins.email })
    .from(admins)
    .where(eq(admins.id, id));
  const roles = await tx
    .select({ role: adminRoles.role })
    .from(adminRoles)
    .where(eq(adminRoles.adminId, id));
  const scopes = await tx
    .select({ id: adminEventScopes.eventId })
    .from(adminEventScopes)
    .where(eq(adminEventScopes.adminId, id));
  const allEvents =
    account?.email === PANEL_ADMIN_EMAIL
      ? await tx.execute(sql`select id from events order by id`)
      : null;
  return {
    adminId: id,
    roles: roles.map((r) => r.role),
    eventScopes: allEvents
      ? allEvents.map((row) => String(row.id))
      : scopes.map((s) => s.id),
  };
}
export async function updateAdmin(
  tx: DbTx,
  id: string,
  data: Partial<typeof admins.$inferInsert>,
) {
  await tx.update(admins).set(data).where(eq(admins.id, id));
}
export async function insertSession(
  tx: DbTx,
  data: typeof adminSessions.$inferInsert,
) {
  return (await tx.insert(adminSessions).values(data).returning())[0];
}
export async function sessionRecord(tx: DbTx, hash: string, lock = false) {
  const q = tx
    .select({ session: adminSessions, disabledAt: admins.disabledAt })
    .from(adminSessions)
    .innerJoin(admins, eq(admins.id, adminSessions.adminId))
    .where(
      and(eq(adminSessions.tokenHash, hash), isNull(adminSessions.revokedAt)),
    );
  return (lock ? await q.for("update", { of: adminSessions }) : await q)[0];
}
export async function revokeSessionRecord(tx: DbTx, id: string) {
  return (
    await tx
      .update(adminSessions)
      .set({ revokedAt: new Date() })
      .where(and(eq(adminSessions.id, id), isNull(adminSessions.revokedAt)))
      .returning()
  )[0];
}
async function bumpRateBucket(
  tx: DbTx,
  scope: string,
  keyHash: string,
  windowMs: number,
) {
  const start = new Date(Math.floor(Date.now() / windowMs) * windowMs);
  const [r] = await tx
    .insert(rateLimits)
    .values({
      scope,
      keyHash,
      windowStartsAt: start,
      count: 1,
      expiresAt: new Date(start.getTime() + windowMs * 2),
    })
    .onConflictDoUpdate({
      target: [rateLimits.scope, rateLimits.keyHash, rateLimits.windowStartsAt],
      set: { count: sql`${rateLimits.count}+1` },
    })
    .returning({ count: rateLimits.count });
  return r.count;
}

export async function loginRateAllowed(tx: DbTx, clientIp?: string) {
  await maybeCleanupExpiredRateLimits(tx);
  if (clientIp) {
    const ipHash = tokenHash(clientIp);
    const ipCount = await bumpRateBucket(tx, "admin_login_ip", ipHash, 60_000);
    if (ipCount > 20) return false;
    const scopedCount = await bumpRateBucket(
      tx,
      "admin_login_panel",
      tokenHash(`panel:${clientIp}`),
      60_000,
    );
    return scopedCount <= 10;
  }
  const globalCount = await bumpRateBucket(
    tx,
    "admin_login_global",
    "global",
    60_000,
  );
  return globalCount <= 120;
}

const PANEL_LOCK_WINDOW_MS = 15 * 60_000;
const PANEL_LOCK_MAX_FAILURES = 5;

export async function isPanelIpLocked(tx: DbTx, clientIp: string) {
  const start = new Date(
    Math.floor(Date.now() / PANEL_LOCK_WINDOW_MS) * PANEL_LOCK_WINDOW_MS,
  );
  const [row] = await tx
    .select({ count: rateLimits.count })
    .from(rateLimits)
    .where(
      and(
        eq(rateLimits.scope, "admin_panel_fail_ip"),
        eq(rateLimits.keyHash, tokenHash(clientIp)),
        eq(rateLimits.windowStartsAt, start),
      ),
    );
  return (row?.count ?? 0) >= PANEL_LOCK_MAX_FAILURES;
}

export async function recordPanelIpFailure(tx: DbTx, clientIp: string) {
  await bumpRateBucket(
    tx,
    "admin_panel_fail_ip",
    tokenHash(clientIp),
    PANEL_LOCK_WINDOW_MS,
  );
}

export async function clearPanelIpFailures(tx: DbTx, clientIp: string) {
  await tx
    .delete(rateLimits)
    .where(
      and(
        eq(rateLimits.scope, "admin_panel_fail_ip"),
        eq(rateLimits.keyHash, tokenHash(clientIp)),
      ),
    );
}
