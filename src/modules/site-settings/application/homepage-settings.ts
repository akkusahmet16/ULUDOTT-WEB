import "server-only";
import type { Actor } from "../../../lib/logging/audit.ts";
import { requirePermission } from "../../admin/domain/permissions.ts";
import { assertSiteAsset } from "../../media/application/site-assets.ts";
import {
  homepageSettingsSchema,
  defaultHomepageSettings,
} from "../domain/homepage.ts";
import { readSetting, writeSetting } from "./store.ts";

export const getHomepageSettings = () =>
  readSetting("homepage", homepageSettingsSchema, defaultHomepageSettings);

export async function saveHomepageSettings(
  actor: Actor,
  input: unknown,
  expectedRevision: number,
) {
  requirePermission(actor, "content.write");
  const data = homepageSettingsSchema.parse(input);
  const imagePaths = [
    data.storyPanels.leftImage,
    data.storyPanels.rightImage,
    data.storyPanels.ulujamVideoCover,
    data.storyPanels.gamesDialogCover,
    data.communityWorld.image,
    ...data.storyPanels.customGames.map((g) => g.image),
  ];
  for (const imagePath of imagePaths) {
    if (imagePath && imagePath.trim() !== "") {
      await assertSiteAsset(imagePath, "all", "image");
    }
  }
  return writeSetting(actor, "homepage", data, expectedRevision);
}
