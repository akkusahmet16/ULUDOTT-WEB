import { NextResponse } from "next/server";
import {
  assertSozlukSameOrigin,
  getSozlukAuthorFromCookies,
  readSozlukJson,
  sozlukErrorResponse,
} from "../../../../../modules/sozluk/application/sozluk-http.ts";
import {
  deleteSozlukEntry,
  updateSozlukEntry,
} from "../../../../../modules/sozluk/application/sozluk-service.ts";
import { updateEntrySchema } from "../../../../../modules/sozluk/domain/validation.ts";

export async function PATCH(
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
    return NextResponse.json({ error: "Giriş gerekli." }, { status: 401 });
  }
  try {
    const { id } = await context.params;
    const body = await readSozlukJson(request, 32 * 1024);
    const input = updateEntrySchema.parse(body);
    const updated = await updateSozlukEntry(author, id, input.content);
    return NextResponse.json({ entry: updated });
  } catch (error) {
    return sozlukErrorResponse(error);
  }
}

export async function DELETE(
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
    return NextResponse.json({ error: "Giriş gerekli." }, { status: 401 });
  }
  try {
    const { id } = await context.params;
    await deleteSozlukEntry(author, id);
    return NextResponse.json({ ok: true });
  } catch (error) {
    return sozlukErrorResponse(error);
  }
}
