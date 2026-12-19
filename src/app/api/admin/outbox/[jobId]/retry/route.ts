import {
  resolveSession,
  SESSION_COOKIE,
} from "../../../../../../lib/auth/session";
import { verifyCsrf, readCookie } from "../../../../../../lib/auth/csrf";
import { SubmissionError } from "../../../../../../modules/forms/domain/submission-error";
import { retryJob } from "../../../../../../worker/claim-job";
const headers = {
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Robots-Tag": "noindex, nofollow",
  "X-Content-Type-Options": "nosniff",
};
export async function POST(
  request: Request,
  ctx: { params: Promise<{ jobId: string }> },
) {
  try {
    try {
      verifyCsrf(request);
    } catch {
      return Response.json(
        { error: "İstek doğrulanamadı" },
        { status: 403, headers },
      );
    }
    const session = await resolveSession(
      readCookie(request, SESSION_COOKIE) ?? "",
    );
    if (!session)
      return Response.json(
        { error: "Oturum gerekli" },
        { status: 401, headers },
      );
    const { jobId } = await ctx.params;
    await retryJob(session.actor, jobId);
    return Response.json({ ok: true }, { headers });
  } catch (error) {
    if (error instanceof SubmissionError) {
      return Response.json(
        { error: error.message },
        { status: error.status, headers },
      );
    }
    if (error instanceof Error && error.message === "Yetki yok") {
      return Response.json({ error: "Yetki yok" }, { status: 403, headers });
    }
    return Response.json(
      { error: "İş yeniden denenemedi" },
      { status: 500, headers },
    );
  }
}
