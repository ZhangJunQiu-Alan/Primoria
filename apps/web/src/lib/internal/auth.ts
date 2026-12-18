import { timingSafeEqual } from "node:crypto";

// Server-to-server authentication for /api/internal/* routes: the background
// job executor, the maintenance sweep, and their callers (the app itself,
// Supabase Cron via pg_net, Vercel Cron). These routes never use browser
// sessions; they are exempt from the Origin check and must authenticate with a
// bearer secret instead.

export const INTERNAL_API_PREFIX = "/api/internal/";

const LOCAL_INTERNAL_SECRET = "primoria-local-internal-secret";
const MIN_PRODUCTION_SECRET_LENGTH = 32;

/** The secret the app and Supabase Cron present on internal calls. */
export function getInternalSecret(): string {
  const configured = process.env.PRIMORIA_INTERNAL_SECRET?.trim();
  if (configured) {
    if (process.env.NODE_ENV === "production" && configured.length < MIN_PRODUCTION_SECRET_LENGTH) {
      throw new Error(`PRIMORIA_INTERNAL_SECRET must be at least ${MIN_PRODUCTION_SECRET_LENGTH} characters in production`);
    }
    return configured;
  }
  if (process.env.NODE_ENV === "production") {
    throw new Error("PRIMORIA_INTERNAL_SECRET is required in production");
  }
  return LOCAL_INTERNAL_SECRET;
}

export function internalAuthorizationHeader(): string {
  return `Bearer ${getInternalSecret()}`;
}

function safeEqual(supplied: string, expected: string) {
  const a = Buffer.from(supplied);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function bearerToken(request: Request): string | null {
  const header = request.headers.get("authorization")?.trim() ?? "";
  const match = /^Bearer\s+(.+)$/i.exec(header);
  return match ? match[1].trim() : null;
}

export type InternalCaller = "internal" | "vercel-cron";

/** Identify an authenticated internal caller, or null. Accepts the internal
 * secret, and Vercel Cron's CRON_SECRET when `allowVercelCron` is set. Never
 * throws for a bad request; throws only on server misconfiguration. */
export function authenticateInternalRequest(
  request: Request,
  { allowVercelCron = false }: { allowVercelCron?: boolean } = {},
): InternalCaller | null {
  const token = bearerToken(request);
  if (!token) return null;
  if (safeEqual(token, getInternalSecret())) return "internal";
  const cronSecret = process.env.CRON_SECRET?.trim();
  if (allowVercelCron && cronSecret && safeEqual(token, cronSecret)) return "vercel-cron";
  return null;
}

/** Uniform response for unauthenticated internal calls: do not reveal that the
 * route exists. */
export function internalNotFound(): Response {
  return new Response(JSON.stringify({ error: "Not found" }), {
    status: 404,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}
