import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import {
  logoutSozlukSession,
  SOZLUK_SESSION_COOKIE,
  sozlukClearCookieOptions,
} from "../../../../../modules/sozluk/application/sozluk-auth-service.ts";
import {
  assertSozlukSameOrigin,
  isHttpsRequest,
  sozlukErrorResponse,
} from "../../../../../modules/sozluk/application/sozluk-http.ts";

export async function POST(request: Request) {
  try {
    assertSozlukSameOrigin(request);
  } catch (error) {
    return sozlukErrorResponse(error);
  }

  const store = await cookies();
  const token = store.get(SOZLUK_SESSION_COOKIE)?.value;
  await logoutSozlukSession(token);
  const response = NextResponse.json({ ok: true });
  response.cookies.set(
    SOZLUK_SESSION_COOKIE,
    "",
    sozlukClearCookieOptions(isHttpsRequest(request)),
  );
  return response;
}
