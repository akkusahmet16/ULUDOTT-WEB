import { adminActor, privateHeaders } from "../../../../../../../modules/forms/application/admin-http";
import { getSubmissionFile } from "../../../../../../../modules/forms/application/submission-admin";
import { SubmissionError } from "../../../../../../../modules/forms/domain/submission-error";
import { ZodError } from "zod";
export const runtime = "nodejs";
export async function GET(req: Request, context: { params: Promise<{ submissionId: string; fileId: string }> }) {
  try {
    const actor = await adminActor(req);
    const { submissionId, fileId } = await context.params;
    const file = await getSubmissionFile(actor, submissionId, fileId);
    const asciiName =
      file.name.replace(/[^\x20-\x7E]/g, "_").replace(/["\\]/g, "_") ||
      "dosya";
    return new Response(new Uint8Array(file.bytes), {
      headers: {
        ...privateHeaders,
        "Content-Type": file.mime,
        "Content-Length": String(file.bytes.length),
        "Content-Disposition": `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(file.name)}`,
      },
    });
  } catch (error) {
    if (error instanceof SubmissionError) {
      return Response.json(
        { error: error.message },
        { status: error.status, headers: privateHeaders },
      );
    }
    if (error instanceof ZodError) {
      return Response.json(
        { error: "Geçersiz kimlik" },
        { status: 400, headers: privateHeaders },
      );
    }
    const message = error instanceof Error ? error.message : "";
    if (message === "Oturum gerekli") {
      return Response.json({ error: message }, { status: 401, headers: privateHeaders });
    }
    if (message === "Yetki yok") {
      return Response.json({ error: message }, { status: 403, headers: privateHeaders });
    }
    if (message === "Başvuru bulunamadı" || message === "Form bulunamadı" || message === "Dosya bulunamadı") {
      return Response.json({ error: "Dosya bulunamadı veya erişim yok" }, { status: 404, headers: privateHeaders });
    }
    return Response.json(
      { error: "Dosya okunamadı" },
      { status: 500, headers: privateHeaders },
    );
  }
}
