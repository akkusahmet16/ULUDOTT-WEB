import "server-only";
import { sql } from "drizzle-orm";
import { withTransaction, type DbTx } from "../lib/database/transaction.ts";
import { loadGoogleConfig } from "../lib/config/wallet.ts";
import { syncCardPasses } from "../modules/wallet/index.ts";
import {
  executeGooglePassSyncOutsideLock,
  planGooglePassSync,
  type GooglePassSyncPlan,
} from "../modules/wallet/application/google-service.ts";
import { GoogleWalletAdapter } from "../modules/wallet/google/google-adapter.ts";
import { readCard } from "../modules/cards/infrastructure/card-repository.ts";
import { removePrivate } from "../modules/media/infrastructure/object-store.ts";
import { claimJobs, completeJob, retryOrDeadLetter } from "./claim-job.ts";
import { JobError, type ClaimedJob } from "../lib/queue/job-types.ts";

type PreparedJobWork =
  | { kind: "done" }
  | { kind: "google_sync"; plan: GooglePassSyncPlan }
  | { kind: "delete_objects"; keys: string[] }
  | { kind: "wallet_revoke"; objectId: string; redact: boolean };

async function assertLease(tx: DbTx, job: ClaimedJob) {
  const valid = await tx.execute(
    sql`select id from outbox where id=${job.id}::uuid and status='processing' and lease_owner=${job.leaseOwner} and attempts=${job.attempts} and lease_until>clock_timestamp() for update`,
  );
  if (!valid.length) throw new JobError("LEASE_LOST");
}

async function prepareJob(tx: DbTx, job: ClaimedJob): Promise<PreparedJobWork> {
  if (["card.changed", "wallet.requested"].includes(job.type)) {
    const [identity] = await tx.execute(
      sql`select a.event_id from cards c join applications a on a.id=c.application_id where c.id=${job.aggregateId}::uuid`,
    );
    if (!identity) return { kind: "done" };
    await tx.execute(
      sql`select id from events where id=${identity.event_id}::uuid for update`,
    );
    await tx.execute(
      sql`select id from cards where id=${job.aggregateId}::uuid for update`,
    );
    const card = await readCard(sql`c.id=${job.aggregateId}::uuid`, tx);
    if (!card) return { kind: "done" };
    // Payload/revision describes an invalidation, never a historical projection to restore.
    await tx.execute(
      sql`update cards set status=${card.status} where id=${card.id}::uuid and revision=${card.revision}`,
    );
    await syncCardPasses(tx, card, false);
    const plan = await planGooglePassSync(tx, card);
    return { kind: "google_sync", plan };
  }
  if (job.type === "game.credit_changed") return { kind: "done" }; // Command already enqueues each affected card revision atomically.
  if (job.type === "media.deleted") {
    const [asset] = await tx.execute(
      sql`select original_key,status from media_assets where id=${job.aggregateId}::uuid`,
    );
    if (!asset || asset.status !== "deleted") return { kind: "done" };
    const variants = await tx.execute(
      sql`select object_key from media_variants where asset_id=${job.aggregateId}::uuid`,
    );
    const keys = [
      String(asset.original_key),
      ...variants.map((v) => String(v.object_key)),
    ].filter(Boolean);
    return { kind: "delete_objects", keys };
  }
  if (job.type === "submission_file.deleted") {
    const objectKey = job.payload?.objectKey;
    if (
      typeof objectKey !== "string" ||
      !objectKey ||
      objectKey.includes("\0") ||
      objectKey.includes("..") ||
      objectKey.startsWith("/")
    ) {
      throw new JobError("UNKNOWN_JOB");
    }
    return { kind: "delete_objects", keys: [objectKey] };
  }
  if (job.type === "wallet.revoke") {
    const objectId = job.payload?.objectId;
    const redact = job.payload?.redact !== "false";
    if (
      typeof objectId !== "string" ||
      !/^[A-Za-z0-9._-]{3,256}$/.test(objectId)
    ) {
      throw new JobError("UNKNOWN_JOB");
    }
    return { kind: "wallet_revoke", objectId, redact };
  }
  throw new JobError("UNKNOWN_JOB");
}

async function executeExternalWork(work: PreparedJobWork): Promise<string | null> {
  if (work.kind === "done") return null;
  if (work.kind === "google_sync") {
    return executeGooglePassSyncOutsideLock(work.plan);
  }
  if (work.kind === "delete_objects") {
    // Perform S3/Garage deletes outside any DB transaction/lock.
    for (const key of work.keys) {
      await removePrivate(key);
    }
    return null;
  }
  if (work.kind === "wallet_revoke") {
    const config = loadGoogleConfig();
    const adapter = new GoogleWalletAdapter(config);
    await adapter.deactivatePass(work.objectId, work.redact);
    return null;
  }
  return null;
}

export async function processBatch(workerId: string, limit = 5) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 50)
    throw Error("BATCH_LIMIT");
  let processed = 0;
  for (let index = 0; index < limit; index++) {
    const [job] = await claimJobs(workerId, 1);
    if (!job) break;
    processed++;
    try {
      const work = await withTransaction(async (tx) => {
        await assertLease(tx, job);
        return prepareJob(tx, job);
      });
      const providerError = await executeExternalWork(work);
      await withTransaction(async (tx) => {
        if (providerError) {
          if (
            !(await retryOrDeadLetter(job, new JobError("PROVIDER_FAILED"), tx))
          )
            throw new JobError("LEASE_LOST");
          return;
        }
        if (!(await completeJob(job, tx))) throw new JobError("LEASE_LOST");
      });
    } catch (error) {
      await retryOrDeadLetter(job, error);
    }
  }
  return processed;
}
