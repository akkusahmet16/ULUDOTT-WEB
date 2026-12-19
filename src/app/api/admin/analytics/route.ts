import { z } from "zod";
import { getAnalyticsSummary } from "../../../../modules/admin/application/analytics-service";
import { adminActor, privateHeaders, formError } from "../../../../modules/forms/application/admin-http";

export const runtime = "nodejs";

const querySchema = z.object({
  days: z.preprocess((value) => {
    if (typeof value !== "string" || !/^\d{1,4}$/.test(value)) return 30;
    const n = Number(value);
    if (!Number.isFinite(n) || !Number.isInteger(n)) return 30;
    return Math.max(1, Math.min(365, n));
  }, z.number().int().min(1).max(365)),
});

export async function GET(request: Request) {
  try {
    const actor = await adminActor(request);
    const hasAccess =
      actor.roles.includes("content_editor") ||
      actor.roles.includes("event_manager") ||
      actor.roles.includes("system_admin");

    if (!hasAccess) {
      return Response.json(
        { error: "Yetki yok" },
        { status: 403, headers: privateHeaders },
      );
    }

    const { searchParams } = new URL(request.url);
    const { days } = querySchema.parse({ days: searchParams.get("days") ?? undefined });
    const summary = await getAnalyticsSummary(days);
    return Response.json(summary, { headers: privateHeaders });
  } catch (error) {
    return formError(error);
  }
}
