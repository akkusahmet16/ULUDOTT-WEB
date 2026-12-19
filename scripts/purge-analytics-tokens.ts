import { sql } from "drizzle-orm";
import { getDatabase, closeDatabase } from "../src/lib/database/client.ts";
import { withTransaction } from "../src/lib/database/transaction.ts";
import {
  siteAnalyticsEvents,
  sitePageViews,
} from "../src/db/schema/analytics.ts";

// Matches private bearer-token and internal paths (including /tr or /en locale prefixes).
const PRIVATE_PATH_REGEX =
  "^/(?:(?:tr|en)/)?(?:kart|takim|yayin-onayi|admin|api)(?:/|$|[?#])";

async function main() {
  const dryRun = process.argv.includes("--dry-run");
  try {
    const viewFilter = sql`${sitePageViews.path} ~* ${PRIVATE_PATH_REGEX}`;
    const eventFilter = sql`${siteAnalyticsEvents.path} ~* ${PRIVATE_PATH_REGEX}`;

    if (dryRun) {
      const db = getDatabase();
      const [pvCount] = await db
        .select({ count: sql<string>`count(*)::text` })
        .from(sitePageViews)
        .where(viewFilter);
      const [evCount] = await db
        .select({ count: sql<string>`count(*)::text` })
        .from(siteAnalyticsEvents)
        .where(eventFilter);

      console.log(
        JSON.stringify({
          mode: "dry-run",
          pageViewsMatched: Number(pvCount?.count ?? 0),
          analyticsEventsMatched: Number(evCount?.count ?? 0),
        }),
      );
      return;
    }

    const result = await withTransaction(async (tx) => {
      const deletedViews = await tx
        .delete(sitePageViews)
        .where(viewFilter)
        .returning({ id: sitePageViews.id });
      const deletedEvents = await tx
        .delete(siteAnalyticsEvents)
        .where(eventFilter)
        .returning({ id: siteAnalyticsEvents.id });
      return {
        pageViewsDeleted: deletedViews.length,
        analyticsEventsDeleted: deletedEvents.length,
      };
    });

    console.log(JSON.stringify({ mode: "purge", ...result }));
  } finally {
    await closeDatabase();
  }
}

main().catch((error) => {
  const name = error instanceof Error ? error.name : "Error";
  console.error(`analytics:purge-tokens failed (${name})`);
  process.exit(1);
});
