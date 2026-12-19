import { NextResponse } from "next/server";
import {
  assertSozlukSameOrigin,
  getSozlukAuthorFromCookies,
  readSozlukJson,
  sozlukErrorResponse,
} from "../../../../modules/sozluk/application/sozluk-http.ts";
import { createSozlukTopicWithEntry } from "../../../../modules/sozluk/application/sozluk-service.ts";
import { createTopicSchema } from "../../../../modules/sozluk/domain/validation.ts";

export async function POST(request: Request) {
  try {
    assertSozlukSameOrigin(request);
  } catch (error) {
    return sozlukErrorResponse(error);
  }

  const author = await getSozlukAuthorFromCookies({ fresh: true });
  if (!author) {
    return NextResponse.json(
      { error: "Başlık açmak için yazar girişi yapmalısınız." },
      { status: 401 },
    );
  }
  try {
    const body = await readSozlukJson(request, 32 * 1024);
    const input = createTopicSchema.parse(body);
    const result = await createSozlukTopicWithEntry(author, input);
    return NextResponse.json(result, { status: 201 });
  } catch (error) {
    return sozlukErrorResponse(error);
  }
}
