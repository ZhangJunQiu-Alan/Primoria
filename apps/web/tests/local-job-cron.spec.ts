import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

// The local stand-in for the production cron: one pass (--once) against a
// recording server, with and without job dispatch.

const web = join(__dirname, "..");
let server: Server | null = null;

afterEach(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = null;
});

async function runCronOnce(dispatch: "on" | "off") {
  const hits: string[] = [];
  server = createServer((req, res) => {
    hits.push(`${req.method} ${req.url}`);
    res.writeHead(202, { "content-type": "application/json" }).end("{}");
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PRIMORIA_DISABLE_LOCAL_ENV: "1",
    PRIMORIA_INTERNAL_BASE_URL: `http://127.0.0.1:${port}`,
    PRIMORIA_INTERNAL_SECRET: "local-cron-test-secret-0123456789abcdef",
  };
  if (dispatch === "off") env.PRIMORIA_JOB_DISPATCH = "off";
  else delete env.PRIMORIA_JOB_DISPATCH;
  const output = await new Promise<string>((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", "scripts/local-job-cron.ts", "--once"], { cwd: web, env });
    let text = "";
    child.stdout.on("data", (chunk) => (text += chunk));
    child.stderr.on("data", (chunk) => (text += chunk));
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve(text) : reject(new Error(`exit ${code}: ${text}`))));
  });
  return { hits, output };
}

describe("local job cron", () => {
  it("sweeps once when job dispatch is on", async () => {
    const { hits } = await runCronOnce("on");
    expect(hits).toEqual(["POST /api/internal/jobs/sweep"]);
  }, 30_000);

  it("does not sweep when job dispatch is off", async () => {
    const { hits, output } = await runCronOnce("off");
    expect(hits).toEqual([]);
    expect(output).toContain("not sweeping");
  }, 30_000);
});
