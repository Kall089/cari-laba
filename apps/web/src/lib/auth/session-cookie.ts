export const SESSION_COOKIE_NAME = "carilaba_session";

const RAW_TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,128}$/;

export function parseSessionCookie(request: Request): string | null {
  const cookieHeader = request.headers.get("cookie");
  if (!cookieHeader) {
    return null;
  }

  const pairs = cookieHeader.split(";");
  for (const pair of pairs) {
    const separatorIndex = pair.indexOf("=");
    if (separatorIndex === -1) {
      continue;
    }

    const name = pair.slice(0, separatorIndex).trim();
    if (name !== SESSION_COOKIE_NAME) {
      continue;
    }

    const rawValue = pair.slice(separatorIndex + 1).trim();
    if (!RAW_TOKEN_PATTERN.test(rawValue)) {
      return null;
    }
    return rawValue;
  }

  return null;
}

export function buildSetSessionCookieHeader(
  rawToken: string,
  options: { readonly secure: boolean; readonly maxAgeSeconds: number },
): string {
  const parts = [
    `${SESSION_COOKIE_NAME}=${rawToken}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${Math.max(0, Math.floor(options.maxAgeSeconds))}`,
  ];

  if (options.secure) {
    parts.push("Secure");
  }

  return parts.join("; ");
}

export function buildClearSessionCookieHeader(options: { readonly secure: boolean }): string {
  const parts = [
    `${SESSION_COOKIE_NAME}=`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    "Max-Age=0",
    "Expires=Thu, 01 Jan 1970 00:00:00 GMT",
  ];

  if (options.secure) {
    parts.push("Secure");
  }

  return parts.join("; ");
}
