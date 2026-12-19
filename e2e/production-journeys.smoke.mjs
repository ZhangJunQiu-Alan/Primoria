// Drives the deployed site as a new learner (sign-up, onboarding and lesson
// generation, quiz, Tutor, materials upload, sharing, saved edits, password
// reset) and writes a Markdown report: node e2e/production-journeys.smoke.mjs
// [-o report.md]. PRIMORIA_E2E_BASE_URL picks the site. Each run creates an
// account and uses model calls.
import { randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import { chromium } from "playwright";
import { isBrowserNoise } from "./page-errors.mjs";

const base = new URL(process.env.PRIMORIA_E2E_BASE_URL || "https://primoria.vercel.app").origin;
const stamp = new Date().toISOString().replace(/[-:.]/g, "");
const email = `primoria-e2e-${stamp}@example.com`;
const password = randomBytes(24).toString("base64url") + "aA7!";
// Screenshots and the report (they can show course content): outside the repo.
const dir = process.env.PRIMORIA_E2E_OUT_DIR || join(tmpdir(), "primoria-live-e2e");
const output = process.argv.includes("-o") ? process.argv[process.argv.indexOf("-o") + 1] : join(dir, stamp + ".md");
const rows = [];
const pending = new Set();
let row, page, learner, firstCourse, firstLesson, tutorCourse;
const jobs = new Map();
const elapsed = start => ((Date.now() - start) / 1000).toFixed(1) + "s";
const check = (value, message) => { if (!value) throw new Error(message); };
const clean = value => stripVTControlCharacters(String(value))
  .replaceAll(password, "[redacted]")
  .replace(/(\/share\/)[^\s/?#"'<>]+/gi, "$1[redacted]")
  .replace(/(\/api\/uploads\/)[^/\s]+/g, "$1[id]")
  .replace(/(https?:\/\/[^\s?#]+)[?#][^\s]*/gi, "$1")
  .replace(/(?:bearer\s+|(?:authorization|set-cookie|cookie|password|secret|(?:access|refresh|reset)?_?token)["']?\s*[:=])[^\n]*/gi, "[redacted]")
  .replace(/[\w-]{40,}(?:\.[\w-]+)*/g, "[redacted]");
const safeUrl = url => { const u = new URL(url); return clean(u.origin + u.pathname); };
function note(text) {
  row.notes.push(clean(text));
  console.log(row.id, clean(text));
}
function track(work) {
  pending.add(work);
  work.finally(() => pending.delete(work)).catch(() => {});
}
function probe(path, status) {
  return (status === 401 && path === "/api/auth/me") ||
    (status === 404 && ["/favicon.ico", "/apple-touch-icon.png"].includes(path));
}
async function snippet(response) {
  try {
    const type = response.headers()["content-type"] || "";
    if (!/text|json/.test(type)) return "[non-text]";
    const raw = await response.text();
    if (type.includes("json")) {
      const data = JSON.parse(raw);
      const fields = ["error", "message", "code", "detail"].filter(k => typeof data?.[k] === "string");
      return fields.length ? clean(JSON.stringify(Object.fromEntries(fields.map(k => [k, data[k]])))).slice(0, 350) : "[no public error fields]";
    }
    return clean(raw.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "").replace(/<[^>]*>/g, " ")).trim().slice(0, 350);
  } catch { return "[body unavailable]"; }
}
async function newPage() {
  const context = await browser.newContext({ viewport: { width: 1500, height: 980 }, locale: "en-US" });
  context.setDefaultTimeout(20000);
  context.setDefaultNavigationTimeout(45000);
  const owners = new WeakMap();
  // A page opened by a journey (the signed-out share, the reset page) reports
  // to that journey even after it ends; the learner's page, opened before the
  // first, reports to whichever journey is running.
  const opener = row ?? null;
  const ownerNow = () => opener ?? row;
  context.on("request", r => owners.set(r, ownerNow()));
  context.on("page", p => {
    p.on("pageerror", e => {
      if (!isBrowserNoise("chromium", e)) ownerNow().errors.push("Page " + safeUrl(p.url()) + " " + clean(e.message));
    });
    p.on("console", m => {
      if (m.type() === "error") ownerNow().errors.push("Console " + safeUrl(p.url()) + " " + clean(m.text()));
    });
  });
  context.on("requestfailed", r => {
    const owner = owners.get(r) || row;
    owner.errors.push(clean(`${r.method()} ${new URL(r.url()).pathname} — ${r.failure()?.errorText || "network failure"} (no HTTP response)`));
  });
  context.on("response", res => {
    const r = res.request();
    const owner = owners.get(r) || row;
    const path = new URL(res.url()).pathname;
    const status = res.status();
    if (status >= 400 && !probe(path, status)) {
      const i = owner.errors.push(clean(`${r.method()} ${path} ${status}`)) - 1;
      track(snippet(res).then(body => { owner.errors[i] += " " + body; }));
    }
    if (!res.ok() || new URL(res.url()).origin !== base) return;
    const match = path.match(/^\/api\/courses\/([^/]+)\/lesson-generation-jobs$/);
    if (match) track(res.json().then(data => jobs.set(match[1], data.jobs || [])));
    if (owner.id === 6 && r.method() === "PUT" && /^\/api\/uploads\/[^/]+\/parts\/\d+$/.test(path))
      owner.parts.add(path.split("/").at(-1));
  });
  const tab = await context.newPage();
  await tab.addLocatorHandler(tab.locator(".lesson-dialog-backdrop"), async () => {
    await tab.keyboard.press("Escape");
    note("Dismissed learning recommendation");
  });
  return tab;
}
function report() {
  const cell = text => text.replaceAll("|", "\\|").replaceAll("\n", "<br>");
  return [
    `# Primoria · ${base}`, "", `Test account · ${email}`, "",
    "| Step | Result | Duration | Notes |", "|---|---|---:|---|",
    ...rows.map(r => `| ${r.id}. ${r.name} | ${r.result} | ${r.time} | ${cell(r.notes.join(" · "))} |`),
    "", ...rows.flatMap(r => [
      `## ${r.id}. ${r.name}`, "",
      ...r.failures.flatMap(f => [`- ${f.message}`, `- URL ${f.url}`, `- Visible UI · ${f.ui}`, `- Screenshot · ${f.path}`]),
      ...(r.errors.length ? r.errors.map(e => "- " + e.replaceAll("\n", " ")) : ["No console, page or request errors observed."]), "",
    ]),
  ].join("\n");
}
async function failure(error) {
  row.result = "FAIL";
  const path = join(dir, `${stamp}-step-${row.id}-${row.failures.length + 1}.png`);
  const alerts = await page.locator('[role="alert"]:visible, .materials-notice.error, .attachment-error, .course-code-save-error, .materials-kg-status.failed, .course-path-note.danger').allInnerTexts().catch(() => []);
  const ui = alerts.filter(Boolean).join(" ") || (await page.locator("body").innerText({ timeout: 2000 }).catch(() => "")).slice(-850);
  const saved = await page.screenshot({ path, timeout: 10000, mask: [page.locator(".auth-password, .library-share-link")] }).then(() => path, () => "capture failed");
  const message = clean(error.message).split("\n").filter(s => s && s !== "Call log:").slice(0, 2).join(" ").slice(0, 320);
  row.failures.push({ message, url: safeUrl(page.url()), ui: clean(ui).replace(/\s+/g, " ") || "No visible error", path: saved });
  note("FAIL " + message);
}
async function step(name, run) {
  page = learner;
  row = { id: rows.length + 1, name, notes: [], errors: [], failures: [], parts: new Set(), result: "PASS" };
  rows.push(row);
  const start = Date.now();
  console.log(row.id, name);
  try { await run(); } catch (error) { await failure(error); }
  row.time = elapsed(start);
  console.log(row.result, row.time);
  await writeFile(output, report());
}
async function go(path) {
  const target = new URL(path, base);
  check(target.origin === base, "Unexpected navigation origin");
  const res = await page.goto(target.href, { waitUntil: "domcontentloaded" });
  check(res?.ok(), "Navigation failed " + res?.status());
  await page.waitForLoadState("load");
  await sleep(450);
}
const loc = selector => page.locator(selector);
async function watching(path, action, method = "POST", timeout = 90000) {
  const [res] = await Promise.all([
    page.waitForResponse(r => r.request().method() === method && new URL(r.url()).pathname === path, { timeout }),
    action(),
  ]);
  return res;
}
async function submit(path, action, method, timeout) {
  const res = await watching(path, action, method, timeout);
  check(res.ok(), clean(`${res.request().method()} ${path} returned ${res.status()}`));
  return res;
}
async function auth(mode) {
  await go("/auth/" + mode);
  await loc("#auth-password").waitFor();
  for (let i = 0; i < 30; i++) {
    await loc("#auth-password").fill("");
    await loc("#auth-password").fill(password);
    if (await loc(".auth-password button").isEnabled()) break;
    await sleep(200);
  }
  if (mode === "sign-up") await loc("#auth-name").fill("E2E Test");
  await loc("#auth-email").fill(email);
  await submit("/api/auth/" + mode, () => loc(".auth-submit").click());
  note(mode + " succeeded");
  await page.waitForURL(u => u.pathname === "/");
  await loc("#onboarding-goal").waitFor();
}
async function account() {
  await auth("sign-up");
  await go("/library");
  for (let attempt = 0; attempt < 3 && !await loc(".nav-account-menu").isVisible(); attempt++) {
    await loc(".nav-account-trigger").filter({ hasText: "E2E Test" }).click();
    await loc(".nav-account-menu").waitFor({ timeout: 2000 }).catch(() => {});
  }
  await submit("/api/auth/sign-out", () => loc(".nav-account-menu-item.danger").click());
  await page.waitForURL(u => u.pathname === "/welcome");
  note("Signed out to /welcome");
  await auth("sign-in");
}
async function onboarding() {
  if (!(await loc("#onboarding-goal").isVisible())) await go("/");
  await loc("#onboarding-goal").fill("I want to learn Python programming fundamentals from scratch, starting with variables and print statements.");
  const primary = () => loc(".onboarding-primary").click();
  await submit("/api/onboarding/goal", primary);
  const stage = page.getByRole("radio", { name: /^(Other|其他)$/ });
  await stage.or(loc(".onboarding-candidate").first()).first().waitFor();
  if (!await stage.isVisible()) await loc(".onboarding-candidate").filter({ hasText: /Python/i }).first().click();
  await stage.click();
  await page.getByRole("radio", { name: /^(Self-directed|自主学习)$/ }).click();
  await submit("/api/onboarding/facts", primary);
  await loc(".onboarding-styles").waitFor();
  const start = Date.now();
  await submit("/api/onboarding/style", primary);
  await loc(".onboarding-styles").waitFor({ state: "hidden" });
  const open = loc('a.onboarding-primary[href^="/course/"]');
  const deadline = start + 600000;
  let prepared = false;
  while (!await open.isVisible()) {
    check(Date.now() < deadline, "No course after 10 minutes");
    if (await loc(".onboarding-candidate:enabled").first().isVisible()) {
      await loc(".onboarding-candidate").filter({ hasText: /Python/i }).first().click();
    }
    check(!await loc('.onboarding-kicker[data-tone="wrong"], .onboarding-alert').first().isVisible(), "Onboarding did not prepare a course");
    if (!prepared && await loc("button.onboarding-primary:enabled").isVisible()) {
      await submit("/api/onboarding/course", primary);
      prepared = true;
    }
    await sleep(750);
  }
  firstCourse = (await open.getAttribute("href")).split("/")[2];
  await open.click();
  await loc(".course-path-cta, .course-path-status, .course-path-step").first().waitFor();
  note("Outline " + elapsed(start));
  while (Date.now() < deadline) {
    const link = loc('a.course-path-cta[href*="lessonId="]').first();
    if (await link.isVisible()) {
      firstLesson = await link.getAttribute("href");
      break;
    }
    const job = jobs.get(firstCourse)?.[0];
    check(job?.status !== "failed" && !await loc(".course-path-note.danger").first().isVisible(), "Lesson generation failed");
    if (job?.lessonId) {
      firstLesson = `/course/${firstCourse}?lessonId=${encodeURIComponent(job.lessonId)}`;
      break;
    }
    if (await loc("button.course-path-cta:enabled").isVisible()) await loc("button.course-path-cta").click();
    await sleep(500);
  }
  check(firstLesson, "No lesson available within 10 minutes");
  await go(firstLesson);
  let last = 0, streamed = false;
  while (Date.now() < deadline) {
    const state = await page.evaluate(() => ({
      count: document.querySelectorAll(".lesson-steps button").length,
      preview: !!document.querySelector(".lesson-streaming"),
      content: !!document.querySelector(".course-block-wrapper .course-block"),
    }));
    if (state.count !== last) {
      note(`${state.count} blocks at ${elapsed(start)}${state.preview ? " (generating)" : ""}`);
      last = state.count;
    }
    const id = new URL(page.url()).searchParams.get("lessonId");
    const job = jobs.get(firstCourse)?.find(j => j.lessonId === id);
    check(job?.status !== "failed", "First lesson job failed");
    if (state.preview && state.content) streamed = true;
    if (state.content && !state.preview && (!job || job.status === "completed")) {
      note(`Ready ${elapsed(start)} from style submission. Streaming ${streamed ? "observed" : "not observed"}`);
      return;
    }
    await sleep(650);
  }
  throw new Error("First lesson timed out after 10 minutes");
}
async function reader() {
  if (!firstLesson) {
    await go("/library");
    const link = loc('.library-card-title[href^="/course/"]').first();
    await link.waitFor();
    firstCourse = (await link.getAttribute("href")).split("/")[2];
    await link.click();
    firstLesson = await loc("a.course-path-cta").getAttribute("href");
  }
  await go(firstLesson);
  await loc(".lesson-steps button").first().waitFor();
}
async function selectBlock(index) {
  const button = loc(".lesson-steps button").nth(index);
  await button.click();
  await loc('.lesson-steps button[aria-current="step"]').and(button).waitFor();
  await loc(".course-block-wrapper .course-block").first().waitFor();
}
async function quiz() {
  await reader();
  const count = await loc(".lesson-steps button").count();
  let scores = 0;
  for (let index = 0; index < count; index++) {
    await selectBlock(index);
    const questions = loc(".course-quiz-question");
    if (!await questions.count()) continue;
    for (const q of await questions.all()) await q.locator("button.course-quiz-choice").first().click();
    await submit(`/api/courses/${firstCourse}/quiz`, () => loc(".lesson-next").click());
    const score = loc(".course-quiz-score");
    await score.waitFor();
    note("Quiz " + (await score.innerText()).replace(/\s+/g, " "));
    scores++;
  }
  note(`Visited ${count} steps`);
  check(scores, "No quiz result in first lesson");
  const popup = loc(".lesson-dialog-backdrop");
  if (await popup.waitFor({ timeout: 10000 }).then(() => true, () => false)) {
    await page.keyboard.press("Escape");
    await popup.waitFor({ state: "hidden" });
    await page.waitForURL(url => !url.searchParams.has("lessonId"), { timeout: 10000 }).catch(() => {});
    note("Dismissed learning recommendation");
  }
}
async function send(text) {
  await loc('[data-copilot-running="false"]').waitFor({ timeout: 45000 });
  const before = await loc(".primoria-copilot-assistant-bubble").count();
  await page.getByTestId("copilot-chat-textarea").fill(text);
  await page.getByTestId("copilot-send-button").click();
  await page.getByTestId("copilot-user-message").filter({ hasText: text.slice(0, 24) }).last().waitFor({ timeout: 30000 });
  return before;
}
async function reply(index, stop = false) {
  const until = Date.now() + 120000;
  let partial = 0;
  while (Date.now() < until) {
    const { running, text } = await page.evaluate(i => {
      const bubble = document.querySelectorAll(".primoria-copilot-assistant-bubble")[i];
      return {
        running: !!document.querySelector('[data-copilot-running="true"]'),
        text: bubble && !bubble.querySelector(".primoria-copilot-thinking") ? bubble.innerText.trim() : "",
      };
    }, index);
    if (text && running) {
      if (!partial) partial = text.length;
      if (stop && text.length >= 15) {
        const started = Date.now();
        await loc('[data-copilot-running="true"] [data-testid="copilot-send-button"]:has(svg rect)').click({ timeout: 4000 });
        await loc('[data-copilot-running="false"]').waitFor({ timeout: 15000 });
        const bubble = loc(".primoria-copilot-assistant-bubble").nth(index);
        await sleep(600);
        const final = await bubble.innerText();
        await sleep(3000);
        check(await bubble.innerText() === final && await loc('[data-copilot-running="false"]').isVisible(), "Answer kept changing after Stop");
        note(`Stop at ${text.length} chars, settled at ${final.length}, stable 3s (${elapsed(started)})`);
        return final;
      }
    }
    if (!running && text) {
      check(!stop, "Answer ended before Stop");
      note(`Reply ${partial} → ${text.length} characters`);
      return { text, streamed: partial > 0 && text.length > partial };
    }
    await sleep(70);
  }
  throw new Error("No completed Tutor response within 120s");
}
async function tutor() {
  await reader();
  const toggle = loc(".lesson-tools > button[aria-pressed]");
  if (await toggle.getAttribute("aria-pressed") === "false") await toggle.click();
  const tasks = [
    async () => {
      const result = await reply(await send("Explain Python variables in plain English in about 120 words with two everyday examples. Use text only."));
      check(result.streamed && /python|variable/i.test(result.text), "Could not verify a growing, relevant reply");
    },
    async () => reply(await send("Write a long plain-text guide to learning Python, with 30 detailed numbered examples, at least 2000 words. Start explaining immediately."), true),
    async () => {
      const file = { name: "worksheet.txt", mimeType: "text/plain", buffer: Buffer.from("The observation label for today's sample is COBALT-572.") };
      await submit("/api/chat-attachments", () => loc('input[type="file"]').first().setInputFiles(file));
      const result = await reply(await send("Read the attached worksheet. What is the exact observation label for the sample? Repeat it exactly."));
      check(/COBALT-572/i.test(result.text), "Attachment label missing from reply");
      note("Tutor read worksheet.txt correctly");
    },
  ];
  for (const action of tasks) {
    try { await action(); } catch (error) { await failure(error); }
  }
}
async function createCourse() {
  await go("/");
  const built = page.waitForResponse(r => new URL(r.url()).pathname === "/api/learning/course" && r.request().method() === "POST", { timeout: 240000 }).catch(() => null);
  await send("Please create a new structured course on linear algebra for me now, starting with vectors and matrix multiplication. I know high school algebra but have never studied matrices. Use the course creation tool.");
  let answered = false;
  const form = loc(".course-intake-form").last();
  const end = Date.now() + 240000;
  while (Date.now() < end) {
    if (!answered && await form.isVisible()) {
      for (const group of await form.locator("fieldset").all()) await group.locator("label").first().click();
      await form.locator('button[type="submit"]').click();
      answered = true;
      note("Answered course intake");
    }
    const res = await Promise.race([built, sleep(600).then(() => false)]);
    if (res === false) continue;
    check(res?.ok(), res ? "Course creation HTTP " + res.status() : "No course creation response");
    tutorCourse = (await res.json()).courseId;
    break;
  }
  check(tutorCourse && tutorCourse !== firstCourse, "Tutor did not create a distinct course");
  // The request names a subject the library has: the course must be in it.
  const read = await page.request.get(new URL(`/api/courses/${tutorCourse}`, base).href);
  check(read.ok(), "Course read HTTP " + read.status());
  const graphId = (await read.json()).course?.graphId ?? null;
  check(graphId === "linear_algebra", "Tutor built the course in " + (graphId ?? "no graph") + ", not linear_algebra");
  await go("/library");
  const title = loc(`.library-card-title[href="/course/${tutorCourse}/outline"], .library-row-name a[href="/course/${tutorCourse}/outline"]`).first();
  await title.waitFor();
  note("Library confirmed new course · " + await title.innerText());
}

function lecturePdf() {
  const lines = [
    "Lecture 1: Photosynthesis and energy transfer",
    "Chlorophyll absorbs light in plant chloroplasts. The light reactions in",
    "thylakoid membranes split water, releasing oxygen and supplying electrons.",
    "Electron transport creates a proton gradient that drives ATP synthesis.",
    "The Calvin cycle uses ATP and NADPH to fix carbon dioxide into sugars.",
    "A leaf in low light fixes less carbon when light limits ATP production.",
    "Compare oxygen production under red, green and blue light at equal intensity.",
  ];
  const content = "BT /F1 13 Tf 48 740 Td 20 TL " + lines.map(line => "(" + line + ") Tj T*").join(" ") +
    " ET\nq 510 0 0 440 48 95 cm /Spectrum Do Q\n";
  const pixels = Buffer.alloc(1400 * 1200 * 3);
  for (let i = 0; i < pixels.length; i += 3) {
    const x = (i / 3 % 1400) / 1400;
    pixels[i] = x * 255;
    pixels[i + 1] = 200 * Math.sin(Math.PI * x);
    pixels[i + 2] = 255 * (1 - x);
  }
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> /XObject << /Spectrum 6 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Length ${content.length} >>\nstream\n${content}endstream`,
    `<< /Type /XObject /Subtype /Image /Width 1400 /Height 1200 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Length ${pixels.length} >>\nstream\n${pixels.toString("latin1")}\nendstream`,
  ];
  let pdf = "%PDF-1.4\n%\xE2\xE3\xCF\xD3\n";
  let xref = "xref\n0 7\n0000000000 65535 f \n";
  for (const [i, object] of objects.entries()) {
    xref += String(pdf.length).padStart(10, "0") + " 00000 n \n";
    pdf += `${i + 1} 0 obj\n${object}\nendobj\n`;
  }
  return Buffer.from(pdf + xref + `trailer\n<< /Root 1 0 R /Size 7 >>\nstartxref\n${pdf.length}\n%%EOF\n`, "latin1");
}
async function materials() {
  await go("/materials");
  const name = "E2E Plant Biology";
  await loc(".folders-create input").fill(name);
  await submit("/api/folders", () => loc(".folders-create button").click());
  await page.waitForURL(u => u.pathname.startsWith("/materials/"));
  await loc(".folder-detail-header").filter({ hasText: name }).waitFor();
  const file = { name: "Lecture 1 Photosynthesis.pdf", mimeType: "application/pdf", buffer: lecturePdf() };
  note(`Created folder, PDF ${file.buffer.length} bytes`);
  const start = Date.now();
  await submit("/api/materials", () => loc('.materials-dropzone input[type="file"]').setInputFiles(file), "POST", 240000);
  await loc(".materials-item").filter({ hasText: "Photosynthesis" }).waitFor();
  note(`${row.parts.size} distinct parts uploaded, material visible after ${elapsed(start)}`);
  check(row.parts.size >= 2, "Multipart upload not confirmed");
  const status = loc(".materials-kg-status").first();
  await status.waitFor();
  note(await status.innerText());
  await loc(".materials-kg-status.ready, .materials-kg-status.failed").first().waitFor({ timeout: 300000 });
  note(await status.innerText() + " at " + elapsed(start));
  check(await loc(".materials-kg-status.ready").isVisible(), "Lecture processing failed");
}
async function share() {
  await go("/library");
  const id = firstCourse || tutorCourse;
  const card = loc(".library-card, .library-row").filter({ has: loc(id ? `a[href="/course/${id}/outline"]` : 'a[href^="/course/"]') }).first();
  await card.locator(".library-more-trigger").click();
  await card.locator('button[role="menuitem"]:not(.danger)').click();
  const title = await loc("#share-course-title").innerText();
  await loc(".library-dialog .library-button.primary").click();
  const link = await loc(".library-share-link input").inputValue();
  check(new URL(link).pathname.startsWith("/share/"), "Invalid share URL");
  page = await newPage();
  await go(link);
  await loc("a.share-import").waitFor();
  check((await loc(".share-hero h1").innerText()).trim() === title.trim(), "Shared title mismatch");
  await loc(".share-lesson-body .course-block").first().waitFor();
  // Hydration errors come after the server-rendered preview is visible.
  await page.waitForLoadState("networkidle").catch(() => {});
  await page.waitForTimeout(2000);
  note("Signed-out preview · " + title + " · " + await loc(".share-lesson-body .course-block").count() + " blocks");
  if (row.errors.some(e => e.startsWith("Page "))) await failure(new Error("Preview rendered with a page error"));
  await page.context().close();
}
async function persist(kind, index) {
  const id = await loc(".course-block-wrapper").getAttribute("data-block-id");
  const marker = "E2E-" + stamp.slice(9, 15);
  const path = "/api/courses/" + new URL(page.url()).pathname.split("/")[2] + "/blocks/" + id;
  const editor = kind === "code" ? loc(".course-code-editor .cm-content") : loc(".course-mind-map-container me-root me-tpc").first();
  if (kind === "code") {
    const language = await loc(".course-code-runner").getAttribute("data-language");
    await editor.click();
    await page.keyboard.press("Control+Home");
    await page.keyboard.insertText((/python/i.test(language) ? "# " : "// ") + marker + "\n");
    await submit(path, () => loc(".course-code-btn.save").click(), "PATCH");
    await loc(".course-code-btn.save:disabled").waitFor();
  } else {
    const original = await editor.innerText();
    await editor.dblclick();
    await loc(".course-mind-map-container #input-box").fill(original + " " + marker);
    await submit(path, () => loc(".lesson-crumbs h1").click(), "PATCH");
  }
  await page.reload({ waitUntil: "domcontentloaded" });
  await selectBlock(index);
  check(await loc(".course-block-wrapper").getAttribute("data-block-id") === id, "Different block after reload");
  await editor.filter({ hasText: marker }).waitFor();
  note(kind + " PATCH and reload confirmed");
}
async function edits() {
  const lessons = new Set(firstLesson ? [firstLesson] : []);
  const tested = new Set();
  for (const id of [firstCourse, tutorCourse].filter(Boolean)) {
    await go(`/course/${id}/outline`);
    await loc(".course-path-step, .course-path-cta, .course-path-status").first().waitFor();
    for (const href of await loc('a[href*="?lessonId="]').evaluateAll(links => links.map(a => a.getAttribute("href")))) lessons.add(href);
  }
  check(lessons.size, "No generated lesson available to inspect");
  for (const lesson of lessons) {
    if (tested.size === 2) break;
    await go(lesson);
    await loc(".lesson-steps button").first().waitFor();
    const count = await loc(".lesson-steps button").count();
    const types = new Set();
    for (let index = 0; index < count && tested.size < 2; index++) {
      await selectBlock(index);
      types.add((await loc(".course-block-wrapper .course-block").first().getAttribute("class")).split("course-block-").at(-1));
      for (const kind of ["code", "mind_map"]) {
        if (tested.has(kind) || !await loc(".course-block-" + kind).count()) continue;
        tested.add(kind);
        try { await persist(kind, index); } catch (error) { await failure(error); }
      }
    }
    note(`${count} blocks · ${[...types].join(", ")}`);
  }
  for (const kind of ["code", "mind_map"]) if (!tested.has(kind)) note(kind + " not present");
  if (!tested.size) row.result = "N/A";
}
async function reset() {
  page = await newPage();
  await go("/login");
  const linked = await loc('a[href="/forgot"]').count();
  await go("/forgot");
  if (!await loc("#auth-email").count()) {
    // No email service: the sign-in form hides the link and this page says so.
    note(`Recovery off · link on sign-in: ${linked ? "shown" : "hidden"} · ${await loc(".auth-page").innerText()}`);
    if (linked) await failure(new Error("Sign-in links to a recovery page that cannot send email"));
    else row.result = "N/A";
    return;
  }
  await loc("#auth-email").fill(email);
  const res = await watching("/api/auth/password-reset/request", () => loc(".auth-submit").click());
  const result = loc(".auth-sent, .auth-alert");
  await result.waitFor();
  note(`HTTP ${res.status()} · ${await result.innerText()}`);
  if (!res.ok()) {
    note("Request rejected with a visible message. No delivery confirmed.");
    await failure(new Error("Reset request unsuccessful (handled UI error)"));
  }
}
await mkdir(dir, { recursive: true });
console.log(base, email, output);
const browser = await chromium.launch({ headless: true, args: ["--use-mock-keychain"] });
try {
  learner = await newPage();
  await step("Account", account);
  await step("Onboarding and first lesson", onboarding);
  await step("Lesson and quiz", quiz);
  await step("Course Tutor", tutor);
  await step("Tutor course and library", createCourse);
  await step("Materials", materials);
  await step("Signed-out share", share);
  await step("Edit persistence", edits);
  await step("Password reset", reset);
} finally {
  await Promise.allSettled([...pending]);
  await browser.close();
  // A page error reported after its journey's own check still fails it.
  for (const r of rows) if (r.result !== "FAIL" && r.errors.some(e => e.startsWith("Page "))) r.result = "FAIL";
  await writeFile(output, report());
  if (rows.some(r => r.result === "FAIL")) process.exitCode = 1;
}
