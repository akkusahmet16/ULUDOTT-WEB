import { revalidateTag } from "next/cache";
import { CACHE_TAGS } from "../../../../lib/cache/tags.ts";
import { z } from "zod";
import { verifyCsrf } from "../../../../lib/auth/csrf";
import { readJson } from "../../../../lib/http/read-json";
import { extractClientIp } from "../../../../lib/security/client-ip";
import { privateHeaders } from "../../../../modules/forms/application/admin-http";
import { gameError } from "../../../../modules/games/application/game-http";
import { approvePublicationName } from "../../../../modules/games/application/credit-consent-service";
export const runtime = "nodejs";
export async function POST(req: Request) {
  try {
    verifyCsrf(req);
    const d = z
      .strictObject({
        token: z.string().max(100),
        publicationName: z.string().max(160),
        consent: z.boolean(),
        expectedRevision: z.int().positive(),
      })
      .parse(await readJson(req));
    const result = await approvePublicationName(
      d.token,
      d.publicationName,
      d.consent,
      d.expectedRevision,
      extractClientIp(req),
    );
    revalidateTag(CACHE_TAGS.games, { expire: 0 });
    return Response.json(result, { headers: privateHeaders });
  } catch (e) {
    return gameError(e);
  }
}
