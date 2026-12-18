import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ after: vi.fn() }));
vi.mock("next/server", async (importOriginal) => ({ ...(await importOriginal<typeof import("next/server")>()), after: mocks.after }));

import { executorContext } from "@/lib/jobs/context";
import { getInternalBaseUrl, scheduleJobRun } from "@/lib/jobs/dispatch";

describe("scheduleJobRun", () => {
  afterEach(() => {
    mocks.after.mockReset();
    vi.unstubAllEnvs();
  });

  it("kicks the executor after the response", () => {
    scheduleJobRun("lessonGeneration", "enqueue");
    expect(mocks.after).toHaveBeenCalledTimes(1);
  });

  it("does nothing inside an executor slice, which claims the job itself", () => {
    executorContext.run({ workerId: "w1" }, () => scheduleJobRun("lessonGeneration", "enqueue"));
    expect(mocks.after).not.toHaveBeenCalled();
  });

  it("does nothing when dispatch is off (previews sharing a database)", () => {
    vi.stubEnv("PRIMORIA_JOB_DISPATCH", "off");
    scheduleJobRun("lessonGeneration", "enqueue");
    expect(mocks.after).not.toHaveBeenCalled();
  });
});

describe("getInternalBaseUrl", () => {
  afterEach(() => vi.unstubAllEnvs());

  function stub(env: Record<string, string | undefined>) {
    for (const key of ["PRIMORIA_INTERNAL_BASE_URL", "VERCEL", "VERCEL_ENV", "VERCEL_URL", "VERCEL_PROJECT_PRODUCTION_URL", "APP_BASE_URL", "PORT"]) {
      vi.stubEnv(key, env[key] ?? "");
    }
  }

  it("prefers the explicit override", () => {
    stub({ PRIMORIA_INTERNAL_BASE_URL: "https://internal.example/", VERCEL: "1", APP_BASE_URL: "https://app.example" });
    expect(getInternalBaseUrl()).toBe("https://internal.example");
  });

  it("calls a preview deployment on its own URL", () => {
    stub({ VERCEL: "1", VERCEL_ENV: "preview", VERCEL_URL: "primoria-git-x.vercel.app", APP_BASE_URL: "https://app.example" });
    expect(getInternalBaseUrl()).toBe("https://primoria-git-x.vercel.app");
  });

  it("calls production on its public domain", () => {
    stub({ VERCEL: "1", VERCEL_ENV: "production", VERCEL_URL: "primoria-abc.vercel.app", APP_BASE_URL: "https://app.example/" });
    expect(getInternalBaseUrl()).toBe("https://app.example");
    stub({ VERCEL: "1", VERCEL_ENV: "production", VERCEL_PROJECT_PRODUCTION_URL: "primoria.vercel.app" });
    expect(getInternalBaseUrl()).toBe("https://primoria.vercel.app");
  });

  it("uses loopback off Vercel even when a public URL is configured", () => {
    stub({ APP_BASE_URL: "https://app.example", PORT: "3122" });
    expect(getInternalBaseUrl()).toBe("http://127.0.0.1:3122");
    stub({});
    expect(getInternalBaseUrl()).toBe("http://127.0.0.1:3000");
  });
});
