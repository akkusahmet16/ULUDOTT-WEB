import "server-only";
import { z } from "zod";
import type { DbTx } from "../lib/database/transaction.ts";
import { outbox } from "../db/schema/operations.ts";

const safeObjectKey = z
  .string()
  .min(1)
  .max(512)
  .refine(
    (key) => !key.includes("\0") && !key.includes("..") && !key.startsWith("/"),
    "Invalid object key",
  );

const safeWalletObjectId = z
  .string()
  .min(3)
  .max(256)
  .regex(/^[A-Za-z0-9._-]+$/, "Invalid wallet object id");

export async function enqueueSubmissionFileDelete(
  tx: DbTx,
  fileId: string,
  objectKey: string,
): Promise<void> {
  const validFileId = z.uuid().parse(fileId);
  const validKey = safeObjectKey.parse(objectKey);
  await tx
    .insert(outbox)
    .values({
      type: "submission_file.deleted",
      aggregateId: validFileId,
      revision: 1,
      payload: { objectKey: validKey },
    })
    .onConflictDoNothing({
      target: [outbox.type, outbox.aggregateId, outbox.revision],
    });
}

export async function enqueueWalletRevoke(
  tx: DbTx,
  passId: string,
  revision: number,
  objectId: string,
  redact = true,
): Promise<void> {
  const validPassId = z.uuid().parse(passId);
  const validRevision = z.int().positive().parse(Math.max(1, revision));
  const validObjectId = safeWalletObjectId.parse(objectId);
  await tx
    .insert(outbox)
    .values({
      type: "wallet.revoke",
      aggregateId: validPassId,
      revision: validRevision,
      payload: {
        objectId: validObjectId,
        redact: redact ? "true" : "false",
      },
    })
    .onConflictDoNothing({
      target: [outbox.type, outbox.aggregateId, outbox.revision],
    });
}
