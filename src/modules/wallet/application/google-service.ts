import "server-only";
import { sql } from "drizzle-orm";
import type { DbTx } from "../../../lib/database/transaction.ts";
import { withTransaction } from "../../../lib/database/transaction.ts";
import { tokenHash } from "../../../lib/auth/crypto.ts";
import {
  googleReadiness,
  loadGoogleConfig,
} from "../../../lib/config/wallet.ts";
import { decryptReplay } from "../../forms/infrastructure/submission-repository.ts";
import { SubmissionError } from "../../forms/domain/submission-error.ts";
import { cardToken } from "../../cards/application/card-service.ts";
import type { readCard } from "../../cards/infrastructure/card-repository.ts";
import {
  lockWalletCard,
  readPasses,
} from "../infrastructure/wallet-repository.ts";
import { GoogleWalletAdapter } from "../google/google-adapter.ts";
import { GoogleWalletError } from "../google/google-client.ts";
import { googleObjectId, type GoogleCard } from "../google/google-pass.ts";
import { requestWalletPass } from "./wallet-service.ts";
import { getMemberCardByToken } from "../../community/application/community-service.ts";
import { z } from "zod";
type Card = NonNullable<Awaited<ReturnType<typeof readCard>>>;
export async function googleCardProjection(
  tx: DbTx,
  card: Card,
): Promise<GoogleCard> {
  if (!card.encrypted) throw Error("CHECKIN_UNAVAILABLE");
  const checkin = z
    .object({ token: cardToken })
    .parse(decryptReplay(card.encrypted, "check-in:" + card.id));
  const [result] = await tx.execute(
    sql`select min(aw.rank)::int rank,bool_or(f.id is not null) finalist from memberships m join games g on g.team_id=m.team_id and g.event_id=${card.eventId}::uuid and g.published_at is not null left join awards aw on aw.game_id=g.id left join finalists f on f.game_id=g.id where m.application_id=${card.applicationId}::uuid and m.left_at is null`,
  );
  return {
    id: card.id,
    eventId: card.eventId,
    revision: card.revision,
    name: card.name,
    eventTitle: card.eventTitle,
    teamName: card.teamName,
    status: card.status,
    checkinToken: checkin.token,
    rank: result?.rank ? Number(result.rank) : null,
    finalist: result?.finalist === true,
  };
}
export type GooglePassSyncPlan =
  | { kind: "skip" }
  | { kind: "error"; passId: string; cardStatus: string; code: string }
  | {
      kind: "upsert";
      passId: string;
      objectId: string;
      revision: number;
      cardStatus: string;
      projection: GoogleCard;
    }
  | {
      kind: "deactivate";
      passId: string;
      objectId: string;
      revision: number;
      cardStatus: string;
      erased: boolean;
    };

export async function planGooglePassSync(
  tx: DbTx,
  card: Card,
): Promise<GooglePassSyncPlan> {
  const pass = (await readPasses(card.id, tx)).find(
    (p) => p.provider === "google",
  );
  if (!pass) return { kind: "skip" };
  // Known applied revision/state avoids issuing a historical update on duplicate delivery.
  if (
    card.status === "active" &&
    pass.status === "ready" &&
    pass.providerState === "active" &&
    pass.syncedRevision === card.revision
  )
    return { kind: "skip" };
  if (
    card.status !== "active" &&
    pass.providerState === "revoked" &&
    pass.syncedRevision === card.revision
  )
    return { kind: "skip" };
  try {
    const config = loadGoogleConfig(),
      id = googleObjectId(config.issuerId, card.id);
    if (pass.objectId !== id) {
      if (pass.providerState !== "unknown" || pass.syncedRevision !== 0)
        throw new GoogleWalletError("GOOGLE_IDENTITY_CHANGED");
      await tx.execute(
        sql`update wallet_passes set object_id=${id} where id=${pass.id}::uuid`,
      );
    }
    if (card.status === "active") {
      return {
        kind: "upsert",
        passId: pass.id,
        objectId: id,
        revision: card.revision,
        cardStatus: card.status,
        projection: await googleCardProjection(tx, card),
      };
    }
    return {
      kind: "deactivate",
      passId: pass.id,
      objectId: id,
      revision: card.revision,
      cardStatus: card.status,
      erased: card.erased,
    };
  } catch (error) {
    const code =
      error instanceof GoogleWalletError
        ? error.code
        : error instanceof Error &&
            error.message === "GOOGLE_CONFIG_UNAVAILABLE"
          ? "GOOGLE_CONFIG_UNAVAILABLE"
          : "GOOGLE_UNAVAILABLE";
    return { kind: "error", passId: pass.id, cardStatus: card.status, code };
  }
}

const passWriteChains = new Map<string, Promise<unknown>>();

async function serializePassWrite<T>(
  passId: string,
  task: () => Promise<T>,
): Promise<T> {
  const prev = passWriteChains.get(passId) ?? Promise.resolve();
  const next = prev.then(task, task);
  const tail = next.then(
    () => undefined,
    () => undefined,
  );
  passWriteChains.set(passId, tail);
  try {
    return await next;
  } finally {
    if (passWriteChains.get(passId) === tail) {
      passWriteChains.delete(passId);
    }
  }
}

async function applyGooglePassSyncPlan(plan: GooglePassSyncPlan): Promise<string | null> {
  if (plan.kind === "skip") return null;
  return serializePassWrite(plan.passId, async () => {
    if (plan.kind === "error") {
      await withTransaction(async (tx) => {
        await tx.execute(
          sql`update wallet_passes set status=${plan.cardStatus === "active" ? (plan.code === "GOOGLE_CONFIG_UNAVAILABLE" ? "pending" : "failed") : "revoked"},last_error_code=${plan.code},updated_at=clock_timestamp() where id=${plan.passId}::uuid`,
        );
      });
      return plan.code;
    }
    try {
      const config = loadGoogleConfig();
      const adapter = new GoogleWalletAdapter(config);
      if (plan.kind === "upsert") {
        // Re-check desired state right before contacting Google so a stale upsert
        // cannot overwrite a newer revocation or erasure.
        const [latest] = await withTransaction(async (tx) => {
          const rows = await tx.execute(
            sql`select c.status,c.erased,c.revision from wallet_passes wp join cards c on c.id=wp.card_id where wp.id=${plan.passId}::uuid`,
          );
          return rows as unknown as Array<{
            status: string;
            erased: boolean;
            revision: number;
          }>;
        });
        if (!latest || latest.status !== "active" || latest.erased) {
          await adapter.deactivatePass(plan.objectId, latest?.erased ?? true);
          await withTransaction(async (tx) => {
            await tx.execute(
              sql`update wallet_passes set status='revoked',provider_state='revoked',last_error_code=null,updated_at=clock_timestamp() where id=${plan.passId}::uuid`,
            );
          });
          return null;
        }
        if (latest.revision > plan.revision) {
          return null;
        }
        await adapter.upsertPass(plan.projection, plan.revision);
        // Confirm the card remained active at this revision after the HTTP call completed.
        const [postCheck] = await withTransaction(async (tx) => {
          const rows = await tx.execute(
            sql`select c.status,c.erased,c.revision from wallet_passes wp join cards c on c.id=wp.card_id where wp.id=${plan.passId}::uuid`,
          );
          return rows as unknown as Array<{
            status: string;
            erased: boolean;
            revision: number;
          }>;
        });
        if (!postCheck || postCheck.status !== "active" || postCheck.erased) {
          await adapter.deactivatePass(plan.objectId, postCheck?.erased ?? true);
          await withTransaction(async (tx) => {
            await tx.execute(
              sql`update wallet_passes set status='revoked',provider_state='revoked',last_error_code=null,updated_at=clock_timestamp() where id=${plan.passId}::uuid`,
            );
          });
          return null;
        }
      } else {
        await adapter.deactivatePass(plan.objectId, plan.erased);
      }
      await withTransaction(async (tx) => {
        await tx.execute(
          sql`update wallet_passes set status=${plan.cardStatus === "active" ? "ready" : "revoked"},provider_state=${plan.cardStatus === "active" ? "active" : "revoked"},revision=${plan.revision},synced_revision=${plan.revision},last_error_code=null,updated_at=clock_timestamp() where id=${plan.passId}::uuid and revision<=${plan.revision}`,
        );
      });
      return null;
    } catch (error) {
      const code =
        error instanceof GoogleWalletError
          ? error.code
          : error instanceof Error &&
              error.message === "GOOGLE_CONFIG_UNAVAILABLE"
            ? "GOOGLE_CONFIG_UNAVAILABLE"
            : "GOOGLE_UNAVAILABLE";
      await withTransaction(async (tx) => {
        await tx.execute(
          sql`update wallet_passes set status=${plan.cardStatus === "active" ? (code === "GOOGLE_CONFIG_UNAVAILABLE" ? "pending" : "failed") : "revoked"},last_error_code=${code},updated_at=clock_timestamp() where id=${plan.passId}::uuid and revision<=${plan.revision}`,
        );
      });
      return code;
    }
  });
}

export async function syncGooglePass(
  tx: DbTx,
  card: Card,
): Promise<string | null> {
  const pass = (await readPasses(card.id, tx)).find(
    (p) => p.provider === "google",
  );
  if (!pass) return null;
  if (
    card.status === "active" &&
    pass.status === "ready" &&
    pass.providerState === "active" &&
    pass.syncedRevision === card.revision
  )
    return null;
  if (
    card.status !== "active" &&
    pass.providerState === "revoked" &&
    pass.syncedRevision === card.revision
  )
    return null;
  try {
    const config = loadGoogleConfig(),
      adapter = new GoogleWalletAdapter(config),
      id = googleObjectId(config.issuerId, card.id);
    if (pass.objectId !== id) {
      if (pass.providerState !== "unknown" || pass.syncedRevision !== 0)
        throw new GoogleWalletError("GOOGLE_IDENTITY_CHANGED");
      await tx.execute(
        sql`update wallet_passes set object_id=${id} where id=${pass.id}::uuid`,
      );
    }
    if (card.status === "active")
      await adapter.upsertPass(
        await googleCardProjection(tx, card),
        card.revision,
      );
    else await adapter.deactivatePass(id, card.erased);
    await tx.execute(
      sql`update wallet_passes set status=${card.status === "active" ? "ready" : "revoked"},provider_state=${card.status === "active" ? "active" : "revoked"},revision=${card.revision},synced_revision=${card.revision},last_error_code=null,updated_at=clock_timestamp() where id=${pass.id}::uuid`,
    );
    return null;
  } catch (error) {
    const code =
      error instanceof GoogleWalletError
        ? error.code
        : error instanceof Error &&
            error.message === "GOOGLE_CONFIG_UNAVAILABLE"
          ? "GOOGLE_CONFIG_UNAVAILABLE"
          : "GOOGLE_UNAVAILABLE";
    await tx.execute(
      sql`update wallet_passes set status=${card.status === "active" ? (code === "GOOGLE_CONFIG_UNAVAILABLE" ? "pending" : "failed") : "revoked"},last_error_code=${code},updated_at=clock_timestamp() where id=${pass.id}::uuid`,
    );
    return code;
  }
}

export async function executeGooglePassSyncOutsideLock(
  plan: GooglePassSyncPlan,
): Promise<string | null> {
  return applyGooglePassSyncPlan(plan);
}

export async function requestGooglePass(token: string) {
  await requestWalletPass(token, "google"); // Stores the approved request atomically; provider failure cannot erase it.
  // Phase 1: hold row lock only while validating eligibility and snapshotting desired pass projection.
  const prepared = await withTransaction(async (tx) => {
    const card = await lockWalletCard(
      tx,
      sql`c.token_hash=${tokenHash(token)}`,
    );
    if (!card) throw new SubmissionError(404, "Kart bulunamadı");
    if (card.status !== "active" || card.expired)
      throw new SubmissionError(
        403,
        "Wallet için onaylı aktif katılım gerekli",
      );
    const readiness = googleReadiness();
    if (readiness === "unconfigured")
      return { error: "GOOGLE_CONFIG_UNAVAILABLE" as const };
    const plan = await planGooglePassSync(tx, card);
    const projection =
      plan.kind === "upsert"
        ? plan.projection
        : await googleCardProjection(tx, card);
    return { plan, projection, readiness };
  });
  if ("error" in prepared)
    throw new SubmissionError(
      503,
      "Google Wallet şu anda hazır değil veya sağlayıcı isteği tamamlanamadı",
    );
  // Phase 2 & 3: perform Google OAuth/Wallet HTTP calls outside any DB lock, then record result.
  const error = await applyGooglePassSyncPlan(prepared.plan);
  if (error)
    throw new SubmissionError(
      503,
      "Google Wallet şu anda hazır değil veya sağlayıcı isteği tamamlanamadı",
    );
  const config = loadGoogleConfig();
  const adapter = new GoogleWalletAdapter(config);
  return {
    url: adapter.createSaveLink(prepared.projection, config.appOrigin),
    readiness: prepared.readiness,
  };
}

export async function requestCommunityGooglePass(token: string) {
  if (googleReadiness() === "unconfigured") {
    throw new SubmissionError(503, "Google Wallet henüz yapılandırılmadı");
  }
  const { grantId } = await getMemberCardByToken(token);
  const adapter = new GoogleWalletAdapter(loadGoogleConfig());
  await adapter.ensureCommunityPass(grantId);
  const saveUrl = adapter.createCommunitySaveLink(grantId);
  return {
    url: saveUrl,
    readiness: googleReadiness(),
  };
}

