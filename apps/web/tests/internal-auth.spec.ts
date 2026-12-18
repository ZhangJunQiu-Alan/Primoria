import { afterEach, describe, expect, it, vi } from "vitest";
import { validateRequestOrigin } from "../src/lib/auth/origin";
import {
  INTERNAL_API_PREFIX,
  authenticateInternalRequest,
  getInternalSecret,
  internalAuthorizationHeader,
  internalNotFound,
} from "../src/lib/internal/auth";

const SECRET = "s".repeat(40);

afterEach(() => {
  vi.unstubAllEnvs();
});

function req(headers: Record<string, string> = {}) {
  return new Request("https://primoria.test/api/internal/jobs/run", { method: "POST", headers });
}

describe("internal route authentication", () => {
  it("accepts the internal bearer secret", () => {
    vi.stubEnv("PRIMORIA_INTERNAL_SECRET", SECRET);
    expect(authenticateInternalRequest(req({ authorization: `Bearer ${SECRET}` }))).toBe("internal");
    expect(authenticateInternalRequest(req({ authorization: internalAuthorizationHeader() }))).toBe("internal");
  });

  it("rejects missing, malformed and wrong secrets", () => {
    vi.stubEnv("PRIMORIA_INTERNAL_SECRET", SECRET);
    expect(authenticateInternalRequest(req())).toBeNull();
    expect(authenticateInternalRequest(req({ authorization: SECRET }))).toBeNull();
    expect(authenticateInternalRequest(req({ authorization: `Bearer ${SECRET}x` }))).toBeNull();
    expect(authenticateInternalRequest(req({ authorization: "Bearer " }))).toBeNull();
  });

  it("accepts CRON_SECRET only where Vercel Cron is allowed", () => {
    vi.stubEnv("PRIMORIA_INTERNAL_SECRET", SECRET);
    vi.stubEnv("CRON_SECRET", "c".repeat(40));
    const cron = req({ authorization: `Bearer ${"c".repeat(40)}` });
    expect(authenticateInternalRequest(cron)).toBeNull();
    expect(authenticateInternalRequest(cron, { allowVercelCron: true })).toBe("vercel-cron");
  });

  it("fails closed in production without a strong secret", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("PRIMORIA_INTERNAL_SECRET", "");
    expect(() => getInternalSecret()).toThrow(/required in production/);
    vi.stubEnv("PRIMORIA_INTERNAL_SECRET", "short");
    expect(() => getInternalSecret()).toThrow(/at least 32/);
  });

  it("uses a fixed local secret outside production", () => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("PRIMORIA_INTERNAL_SECRET", "");
    expect(getInternalSecret()).toBe("primoria-local-internal-secret");
  });

  it("answers unauthenticated calls with an opaque 404", async () => {
    const response = internalNotFound();
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "Not found" });
  });
});

describe("internal routes skip the browser Origin check", () => {
  it("does not require Origin on /api/internal/*", () => {
    const headers = new Headers({ host: "primoria.test" });
    expect(validateRequestOrigin({ method: "POST", pathname: `${INTERNAL_API_PREFIX}jobs/run`, url: "https://primoria.test/api/internal/jobs/run", headers })).toEqual({ ok: true });
  });

  it("still protects look-alike paths", () => {
    const headers = new Headers({ host: "primoria.test" });
    for (const pathname of ["/api/internals/jobs", "/api/internal", "/api/profile"]) {
      expect(validateRequestOrigin({ method: "POST", pathname, url: `https://primoria.test${pathname}`, headers }).ok).toBe(false);
    }
  });
});
