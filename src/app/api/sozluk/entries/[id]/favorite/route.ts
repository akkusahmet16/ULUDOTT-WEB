import { NextResponse } from "next/server";
import {
  assertSozlukSameOrigin,
  getSozlukAuthorFromCookies,
  sozlukErrorResponse,
} from "../../../../../../modules/sozluk/application/sozluk-http.ts";
import { favoriteSozlukEntry } from "../../../../../../modules/sozluk/application/sozluk-service.ts";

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
      { error: "Favorilemek için yazar girişi yapmalısınız." },
      { status: 401 },
    );
  }
  try {
    const { id } = await context.params;
    const result = await favoriteSozlukEntry(author, id);
    return NextResponse.json(result);
  } catch (error) {
    return sozlukErrorResponse(error);
  }
}
