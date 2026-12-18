import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ after: vi.fn(), runExecutorInvocation: vi.fn(async () => undefined) }));

vi.mock("next/server", async (importOriginal) => ({ ...(await importOriginal<typeof import("next/server")>()), after: mocks.after }));
vi.mock("@/lib/jobs/invocation", () => ({ runExecutorInvocation: mocks.runExecutorInvocation }));

const SECRET = "internal-secret-for-route-tests-0123456789";
const CRON = "cron-secret-for-route-tests-0123456789";

function request(path: string, init: { method?: string; token?: string; body?: unknown } = {}) {
  return new Request(`http://localhost${path}`, {
    method: init.method ?? "POST",
    headers: init.token ? { authorization: `Bearer ${init.token}`, "content-type": "application/json" } : { "content-type": "application/json" },
    body: init.body === undefined || init.method === "GET" ? undefined : JSON.stringify(init.body),
  });
}

beforeEach(() => {
  vi.stubEnv("PRIMORIA_INTERNAL_SECRET", SECRET);
  vi.stubEnv("CRON_SECRET", CRON);
  mocks.after.mockReset();
  mocks.runExecutorInvocation.mockClear();
});

afterEach(() => vi.unstubAllEnvs());

describe("internal job routes", () => {
  it("run: answers 404 and schedules nothing without the internal secret", async () => {
    const { POST } = await import("../src/app/api/internal/jobs/run/route");
    for (const token of [undefined, "wrong", CRON]) {
      const response = await POST(request("/api/internal/jobs/run", { token, body: { queue: "lessonGeneration" } }));
      expect(response.status).toBe(404);
    }
    expect(mocks.after).not.toHaveBeenCalled();
  });

  it("run: accepts the kick and runs the preferred queue after the response", async () => {
    const { POST } = await import("../src/app/api/internal/jobs/run/route");
    const response = await POST(request("/api/internal/jobs/run", { token: SECRET, body: { queue: "lessonGeneration", reason: "enqueue" } }));
    expect(response.status).toBe(202);
    expect(mocks.after).toHaveBeenCalledTimes(1);
    await mocks.after.mock.calls[0][0]();
    expect(mocks.runExecutorInvocation).toHaveBeenCalledWith(expect.objectContaining({ reason: "enqueue", preferredQueue: "lessonGeneration" }));
  });

  it("run: ignores an unknown queue name", async () => {
    const { POST } = await import("../src/app/api/internal/jobs/run/route");
    await POST(request("/api/internal/jobs/run", { token: SECRET, body: { queue: "drop table", reason: "x" } }));
    await mocks.after.mock.calls[0][0]();
    expect(mocks.runExecutorInvocation).toHaveBeenCalledWith(expect.objectContaining({ preferredQueue: undefined }));
  });

  it("sweep: accepts the internal secret and, for Vercel Cron, CRON_SECRET", async () => {
    const { GET, POST } = await import("../src/app/api/internal/jobs/sweep/route");
    expect((await POST(request("/api/internal/jobs/sweep", { token: SECRET }))).status).toBe(202);
    expect((await GET(request("/api/internal/jobs/sweep", { method: "GET", token: CRON }))).status).toBe(202);
    expect((await GET(request("/api/internal/jobs/sweep", { method: "GET" }))).status).toBe(404);
    expect((await POST(request("/api/internal/jobs/sweep", { token: "wrong" }))).status).toBe(404);
    expect(mocks.after).toHaveBeenCalledTimes(2);
    await mocks.after.mock.calls[0][0]();
    expect(mocks.runExecutorInvocation).toHaveBeenCalledWith(expect.objectContaining({ maintenance: true }));
  });

  it("run and sweep schedule nothing while job dispatch is off", async () => {
    vi.stubEnv("PRIMORIA_JOB_DISPATCH", "off");
    const run = await import("../src/app/api/internal/jobs/run/route");
    const sweep = await import("../src/app/api/internal/jobs/sweep/route");
    const responses = [
      await run.POST(request("/api/internal/jobs/run", { token: SECRET, body: { queue: "lessonGeneration" } })),
      await sweep.POST(request("/api/internal/jobs/sweep", { token: SECRET })),
      await sweep.GET(request("/api/internal/jobs/sweep", { method: "GET", token: CRON })),
    ];
    for (const response of responses) {
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ accepted: false, reason: "job_dispatch_disabled" });
    }
    // Authentication still comes first.
    expect((await sweep.POST(request("/api/internal/jobs/sweep", { token: "wrong" }))).status).toBe(404);
    expect(mocks.after).not.toHaveBeenCalled();
    expect(mocks.runExecutorInvocation).not.toHaveBeenCalled();
  });
});
