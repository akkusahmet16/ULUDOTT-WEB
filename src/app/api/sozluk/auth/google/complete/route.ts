import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import {
  completeGoogleOnboarding,
  SOZLUK_ONBOARDING_COOKIE,
  SOZLUK_SESSION_COOKIE,
  sozlukClearCookieOptions,
  sozlukCookieOptions,
  verifyGoogleOnboardingToken,
} from "../../../../../../modules/sozluk/application/sozluk-auth-service.ts";
import {
  assertSozlukSameOrigin,
  isHttpsRequest,
  readSozlukJson,
  sozlukErrorResponse,
} from "../../../../../../modules/sozluk/application/sozluk-http.ts";
import { googleOnboardingSchema } from "../../../../../../modules/sozluk/domain/validation.ts";

export async function POST(request: Request) {
  try {
    assertSozlukSameOrigin(request);
  } catch (error) {
    return sozlukErrorResponse(error);
  }

  const https = isHttpsRequest(request);
  const store = await cookies();
  const onboardingToken = store.get(SOZLUK_ONBOARDING_COOKIE)?.value;
  const claims = verifyGoogleOnboardingToken(onboardingToken);
  if (!claims) {
    const response = NextResponse.json(
      { error: "Google oturum doğrulaması süresi dolmuş. Tekrar giriş yapın." },
      { status: 401 },
    );
    response.cookies.set(
      SOZLUK_ONBOARDING_COOKIE,
      "",
      sozlukClearCookieOptions(https),
    );
    return response;
  }

  try {
    const body = await readSozlukJson(request, 16 * 1024);
    const input = googleOnboardingSchema.parse(body);
    const { token, author } = await completeGoogleOnboarding(claims, input);
    const response = NextResponse.json({ author }, { status: 201 });
    response.cookies.set(
      SOZLUK_ONBOARDING_COOKIE,
      "",
      sozlukClearCookieOptions(https),
    );
    response.cookies.set(
      SOZLUK_SESSION_COOKIE,
      token,
      sozlukCookieOptions(https),
    );
    return response;
  } catch (error) {
    return sozlukErrorResponse(error);
  }
}
