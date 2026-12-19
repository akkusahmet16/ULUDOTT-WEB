import { deleteOrAnonymizeExpired } from "./retention.ts";
import { randomUUID } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import { closeDatabase } from "../lib/database/client.ts";
import { reconcileWalletBatch } from "../modules/wallet/index.ts";
import { processBatch } from "./handlers.ts";
const workerId = "worker-" + randomUUID();
let stopping = false;
let sweepCursor: string | undefined;
let nextRetention = 0;
process.on("SIGTERM", () => {
  stopping = true;
});
process.on("SIGINT", () => {
  stopping = true;
});
try {
  do {
    if (Date.now() >= nextRetention) {
      try {
        const result = await deleteOrAnonymizeExpired(new Date());
        nextRetention = Date.now() + (result.deleted === 25 ? 60000 : 900000);
      } catch (err) {
        console.error(
          "[worker] retention cycle error:",
          err instanceof Error ? err.message : "UNKNOWN_ERROR",
        );
        nextRetention = Date.now() + 60000;
      }
    }
    try {
      await processBatch(workerId, 5);
    } catch (err) {
      console.error(
        "[worker] outbox batch error:",
        err instanceof Error ? err.message : "UNKNOWN_ERROR",
      );
    }
    try {
      sweepCursor = await reconcileWalletBatch(sweepCursor);
    } catch (err) {
      console.error(
        "[worker] wallet reconcile error:",
        err instanceof Error ? err.message : "UNKNOWN_ERROR",
      );
    }
    if (process.argv.includes("--once")) break;
    if (!stopping) await setTimeout(1000);
  } while (!stopping);
} catch {
  console.error("WORKER_UNAVAILABLE");
  process.exitCode = 1;
} finally {
  await closeDatabase();
}
