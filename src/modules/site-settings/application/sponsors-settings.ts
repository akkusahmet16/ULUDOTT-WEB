import "server-only";
import type { Actor } from "../../../lib/logging/audit.ts";
import { requirePermission } from "../../admin/domain/permissions.ts";
import { assertSiteAsset } from "../../media/application/site-assets.ts";
import {
  sponsorsSettingsSchema,
  defaultSponsorsSettings,
} from "../domain/sponsors.ts";
import { readSetting, writeSetting } from "./store.ts";

export const getSponsorsSettings = () =>
  readSetting("sponsors", sponsorsSettingsSchema, defaultSponsorsSettings);

export async function saveSponsorsSettings(
  actor: Actor,
  input: unknown,
  expectedRevision: number,
) {
  requirePermission(actor, "content.write");
  const data = sponsorsSettingsSchema.parse(input);
  for (const sponsor of data.sponsors) {
    if (sponsor.logoUrl && sponsor.logoUrl.trim() !== "") {
      await assertSiteAsset(sponsor.logoUrl, "all", "image");
    }
  }
  return writeSetting(actor, "sponsors", data, expectedRevision);
}
