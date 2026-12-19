import { NextResponse } from "next/server";
import {
  assertSozlukSameOrigin,
  getSozlukAuthorFromCookies,
  readSozlukJson,
  sozlukErrorResponse,
} from "../../../../../../modules/sozluk/application/sozluk-http.ts";
import { voteSozlukEntry } from "../../../../../../modules/sozluk/application/sozluk-service.ts";
import { voteEntrySchema } from "../../../../../../modules/sozluk/domain/validation.ts";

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
      { error: "Oy vermek için yazar girişi yapmalısınız." },
      { status: 401 },
    );
  }
  try {
    const { id } = await context.params;
    const body = await readSozlukJson(request, 4 * 1024);
    const input = voteEntrySchema.parse(body);
    const result = await voteSozlukEntry(author, id, input.value);
    return NextResponse.json(result);
  } catch (error) {
    return sozlukErrorResponse(error);
  }
}
