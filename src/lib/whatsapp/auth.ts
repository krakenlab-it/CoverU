import { createHash, timingSafeEqual } from "node:crypto";

export type WhatsAppAuthResult =
  | { ok: true }
  | { ok: false; status: 401 | 500; code: string; message: string };

function sha256Digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

/**
 * Constant-time string comparison using fixed-length SHA-256 digests so
 * neither content nor secret length leaks via timing.
 */
export function constantTimeEqual(a: string, b: string): boolean {
  return timingSafeEqual(sha256Digest(a), sha256Digest(b));
}

function extractBearerToken(request: Request): string | null {
  const header = request.headers.get("authorization");
  if (!header) return null;
  const match = header.match(/^Bearer\s+(\S+)$/i);
  return match ? match[1] : null;
}

/**
 * Verifies `Authorization: Bearer <COVERU_API_KEY>` against `COVERU_API_KEY`.
 * Denies safely with 500 when the env var is unset or empty, and 401 when the
 * header is missing, malformed, or does not match. Never logs or echoes keys.
 */
export function verifyWhatsAppBearerAuth(
  request: Request,
  configuredKey: string | undefined = process.env.COVERU_API_KEY,
): WhatsAppAuthResult {
  const expected = configuredKey?.trim();
  if (!expected) {
    return {
      ok: false,
      status: 500,
      code: "service_misconfigured",
      message: "WhatsApp agent authentication is not configured",
    };
  }

  const provided = extractBearerToken(request);
  if (!provided) {
    return {
      ok: false,
      status: 401,
      code: "unauthorized",
      message: "Missing or invalid Authorization header",
    };
  }

  if (!constantTimeEqual(provided, expected)) {
    return {
      ok: false,
      status: 401,
      code: "unauthorized",
      message: "Invalid bearer token",
    };
  }

  return { ok: true };
}
