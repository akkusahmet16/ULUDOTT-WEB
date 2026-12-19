import { NextResponse } from "next/server";
import {
  assertSozlukSameOrigin,
  getSozlukAuthorFromCookies,
  readSozlukJson,
  sozlukErrorResponse,
} from "../../../../modules/sozluk/application/sozluk-http.ts";
import { createSozlukEntry } from "../../../../modules/sozluk/application/sozluk-service.ts";
import { createEntrySchema } from "../../../../modules/sozluk/domain/validation.ts";

export async function POST(request: Request) {
  try {
    assertSozlukSameOrigin(request);
  } catch (error) {
    return sozlukErrorResponse(error);
  }

  const author = await getSozlukAuthorFromCookies({ fresh: true });
  if (!author) {
    return NextResponse.json(
      { error: "Entry girmek için yazar girişi yapmalısınız." },
      { status: 401 },
    );
  }
  try {
    const body = await readSozlukJson(request, 32 * 1024);
    const input = createEntrySchema.parse(body);
    const result = await createSozlukEntry(author, input);
    return NextResponse.json(result, { status: 201 });
  } catch (error) {
    return sozlukErrorResponse(error);
  }
}
