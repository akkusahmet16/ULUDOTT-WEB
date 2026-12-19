import "server-only";
import type { Actor } from "../../../lib/logging/audit.ts";
import { requirePermission } from "../../admin/domain/permissions.ts";
import { assertSiteAsset } from "../../media/application/site-assets.ts";
import {
  placesSettingsSchema,
  defaultPlacesSettings,
} from "../domain/places.ts";
import { readSetting, writeSetting } from "./store.ts";

export const getPlacesSettings = () =>
  readSetting("places", placesSettingsSchema, defaultPlacesSettings);

export async function savePlacesSettings(
  actor: Actor,
  input: unknown,
  expectedRevision: number,
) {
  requirePermission(actor, "content.write");
  const data = placesSettingsSchema.parse(input);
  for (const scene of data.scenes) {
    if (scene.image && scene.image.trim() !== "") {
      await assertSiteAsset(scene.image, "all", "image");
    }
  }
  return writeSetting(actor, "places", data, expectedRevision);
}
