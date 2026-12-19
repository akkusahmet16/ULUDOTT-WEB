import { NextResponse } from "next/server";
import {
  assertSozlukSameOrigin,
  enforceSozlukRateLimit,
  getSozlukAuthorFromCookies,
  readSozlukJson,
  sozlukErrorResponse,
} from "../../../../../../modules/sozluk/application/sozluk-http.ts";
import { reportSozlukEntry } from "../../../../../../modules/sozluk/application/sozluk-service.ts";
import { reportEntrySchema } from "../../../../../../modules/sozluk/domain/validation.ts";

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  try {
    assertSozlukSameOrigin(request);
  } catch (error) {
    return sozlukErrorResponse(error);
  }

  const author = await getSozlukAuthorFromCookies({ fresh: true });
  if (!author) {
    return NextResponse.json(
      { error: "Şikayet etmek için yazar girişi yapmalısınız." },
      { status: 401 },
    );
  }
  try {
    enforceSozlukRateLimit("sozluk_report", author.id, 10, 60);
    const { id } = await context.params;
    const body = await readSozlukJson(request, 8 * 1024);
    const input = reportEntrySchema.parse(body);
    const report = await reportSozlukEntry(author, id, input);
    return NextResponse.json(
      { id: report.id, duplicate: report.duplicate },
      { status: report.duplicate ? 200 : 201 },
    );
  } catch (error) {
    return sozlukErrorResponse(error);
  }
}
