import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { equal } from "../../../../../../lib/auth/crypto.ts";
import {
  authenticateWithGoogleProfile,
  createGoogleOnboardingToken,
  SOZLUK_OAUTH_STATE_COOKIE,
  SOZLUK_ONBOARDING_COOKIE,
  SOZLUK_SESSION_COOKIE,
  sozlukClearCookieOptions,
  sozlukCookieOptions,
} from "../../../../../../modules/sozluk/application/sozluk-auth-service.ts";
import {
  isHttpsRequest,
  resolveSozlukOrigin,
} from "../../../../../../modules/sozluk/application/sozluk-http.ts";

const OAUTH_FETCH_TIMEOUT_MS = 10_000;

function redirectWithAuthError(
  origin: string,
  homePath: string,
  code: string,
  isHttps: boolean,
  clearStateCookie = true,
) {
  const response = NextResponse.redirect(`${origin}${homePath}?auth_error=${encodeURIComponent(code)}`);
  if (clearStateCookie) {
    response.cookies.set(
      SOZLUK_OAUTH_STATE_COOKIE,
      "",
      sozlukClearCookieOptions(isHttps),
    );
  }
  return response;
}

function mapAuthErrorCode(error: unknown): string {
  if (!(error instanceof Error)) return "server_error";
  switch (error.message) {
    case "SOZLUK_ACCOUNT_BANNED":
      return "banned";
    case "SOZLUK_GOOGLE_LINK_CONFLICT":
      return "link_conflict";
    case "SOZLUK_EMAIL_TAKEN":
      return "email_taken";
    default:
      return "server_error";
  }
}

export async function GET(request: Request) {
  const { origin, isSubdomain } = resolveSozlukOrigin(request);
  const https = isHttpsRequest(request);
  const homePath = isSubdomain ? "/" : "/sozluk";
  const url = new URL(request.url);
  const code = url.searchParams.get("code");
  const returnedState = url.searchParams.get("state");

  const clientId = process.env.GOOGLE_CLIENT_ID?.trim();
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET?.trim();
  if (!clientId || !clientSecret || !code || !returnedState) {
    return redirectWithAuthError(origin, homePath, "oauth", https);
  }

  const store = await cookies();
  const rawStateCookie = store.get(SOZLUK_OAUTH_STATE_COOKIE)?.value;
  if (!rawStateCookie) {
    return redirectWithAuthError(origin, homePath, "state", https, false);
  }

  let parsedState: { state?: unknown; codeVerifier?: unknown };
  try {
    const parsed = JSON.parse(rawStateCookie) as unknown;
    if (!parsed || typeof parsed !== "object") {
      return redirectWithAuthError(origin, homePath, "state", https);
    }
    parsedState = parsed as { state?: unknown; codeVerifier?: unknown };
  } catch {
    return redirectWithAuthError(origin, homePath, "state", https);
  }

  if (
    typeof parsedState.state !== "string" ||
    typeof parsedState.codeVerifier !== "string" ||
    !parsedState.state ||
    !parsedState.codeVerifier ||
    !equal(parsedState.state, returnedState)
  ) {
    return redirectWithAuthError(origin, homePath, "state", https);
  }

  let tokenData: { access_token?: unknown };
  try {
    const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      signal: AbortSignal.timeout(OAUTH_FETCH_TIMEOUT_MS),
      body: new URLSearchParams({
        code,
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uri: `${origin}/api/sozluk/auth/google/callback`,
        grant_type: "authorization_code",
        code_verifier: parsedState.codeVerifier,
      }),
    });
    if (!tokenRes.ok) {
      return redirectWithAuthError(origin, homePath, "token", https);
    }
    tokenData = (await tokenRes.json()) as { access_token?: unknown };
  } catch {
    return redirectWithAuthError(origin, homePath, "provider_error", https);
  }

  if (typeof tokenData.access_token !== "string" || !tokenData.access_token) {
    return redirectWithAuthError(origin, homePath, "token", https);
  }

  let userInfo: {
    sub?: unknown;
    email?: unknown;
    email_verified?: unknown;
  };
  try {
    const userRes = await fetch(
      "https://openidconnect.googleapis.com/v1/userinfo",
      {
        headers: { Authorization: `Bearer ${tokenData.access_token}` },
        signal: AbortSignal.timeout(OAUTH_FETCH_TIMEOUT_MS),
      },
    );
    if (!userRes.ok) {
      return redirectWithAuthError(origin, homePath, "userinfo", https);
    }
    userInfo = (await userRes.json()) as {
      sub?: unknown;
      email?: unknown;
      email_verified?: unknown;
    };
  } catch {
    return redirectWithAuthError(origin, homePath, "provider_error", https);
  }

  if (
    typeof userInfo.sub !== "string" ||
    !userInfo.sub ||
    typeof userInfo.email !== "string" ||
    !userInfo.email ||
    userInfo.email_verified !== true
  ) {
    return redirectWithAuthError(origin, homePath, "email", https);
  }

  try {
    const authResult = await authenticateWithGoogleProfile({
      sub: userInfo.sub,
      email: userInfo.email,
    });

    if (authResult.kind === "signed_in") {
      const response = NextResponse.redirect(`${origin}${homePath}`);
      response.cookies.set(
        SOZLUK_OAUTH_STATE_COOKIE,
        "",
        sozlukClearCookieOptions(https),
      );
      response.cookies.set(
        SOZLUK_SESSION_COOKIE,
        authResult.token,
        sozlukCookieOptions(https),
      );
      return response;
    }

    const onboardingToken = createGoogleOnboardingToken(
      userInfo.sub,
      userInfo.email,
    );
    const response = NextResponse.redirect(
      `${origin}${homePath}?onboarding=1`,
    );
    response.cookies.set(
      SOZLUK_OAUTH_STATE_COOKIE,
      "",
      sozlukClearCookieOptions(https),
    );
    response.cookies.set(
      SOZLUK_ONBOARDING_COOKIE,
      onboardingToken,
      sozlukCookieOptions(https, 900),
    );
    return response;
  } catch (error) {
    return redirectWithAuthError(
      origin,
      homePath,
      mapAuthErrorCode(error),
      https,
    );
  }
}
