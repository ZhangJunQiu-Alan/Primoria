import { MAX_CHARS_PER_DOCUMENT } from "@/lib/ai/attachments";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { normalizeCopilotMessagesWithAttachments } from "@/lib/agent-os";
import {
  clearAttachmentTextCache,
  MAX_DOCUMENT_CHARS_PER_REQUEST,
  MAX_LOADED_ATTACHMENT_BYTES_PER_REQUEST,
  MAX_REFERENCED_ATTACHMENTS_PER_REQUEST,
} from "@/lib/ai/copilot-attachments";
import type { StoredChatAttachment } from "@/lib/chat-attachments/store";
import { runInputOf, withRunMessages } from "@/lib/copilot/run-envelope";
import { parseTutorRunInput } from "@primoria/agent/runtime/inline";

// Provider credentials come from env only (no BYOK); settings carries just the model.
beforeAll(() => {
  process.env.AI_PROVIDER = "openai-compatible";
  process.env.OPENAI_BASE_URL ||= "http://localhost:1";
  process.env.OPENAI_API_KEY ||= "test";
});

beforeEach(() => clearAttachmentTextCache());

const vision = { model: "gpt-4o" };
const textOnly = { model: "deepseek-flash" };

function dataSource(text: string, mimeType: string) {
  return { type: "data", value: Buffer.from(text, "utf8").toString("base64"), mimeType };
}

function userMessage(id: string, content: unknown) {
  return { id, role: "user", content } as never;
}

function assistantMessage(id: string, content: string) {
  return { id, role: "assistant", content } as never;
}

function ref(id: string, filename: string, type = "document") {
  return { type, source: { type: "url", value: `/api/chat-attachments/${id}` }, metadata: { filename } };
}

function attId(n: number) {
  return `catt_${String(n).padStart(24, "x")}`;
}

function stored(id: string, fileName: string, mimeType: string, text: string): StoredChatAttachment {
  const bytes = Buffer.from(text, "utf8");
  return { id, fileName, mimeType, byteLength: bytes.byteLength, bytes };
}

const ATT_DOC = "catt_aaaaaaaaaaaaaaaaaaaaaaaa";
const ATT_IMG = "catt_bbbbbbbbbbbbbbbbbbbbbbbb";
const ATT_GONE = "catt_cccccccccccccccccccccccc";

describe("normalizeCopilotMessagesWithAttachments", () => {
  it("keeps text-only messages", async () => {
    const [message] = await normalizeCopilotMessagesWithAttachments([userMessage("1", "Explain entropy")], vision);
    expect(message.content).toBe("Explain entropy");
  });

  it("turns an inline document into extracted text context", async () => {
    const [message] = await normalizeCopilotMessagesWithAttachments(
      [userMessage("2", [
        { type: "text", text: "Turn this into practice questions." },
        { type: "document", source: dataSource("# Notes\nEntropy worksheet", "text/markdown"), metadata: { filename: "notes.md" } },
      ])],
      vision,
    );
    const json = JSON.stringify(message.content);
    expect(json).toContain("Uploaded document context");
    expect(json).toContain("notes.md");
    expect(json).toContain("Entropy worksheet");
    expect(json).not.toContain('"document"');
  });

  it("emits images as AG-UI image parts that pass the run-input schema", async () => {
    const messages = await normalizeCopilotMessagesWithAttachments(
      [userMessage("3", [
        { type: "text", text: "Explain this screenshot." },
        { type: "image", source: dataSource("fake-image", "image/png"), metadata: { filename: "screen.png" } },
      ])],
      vision,
    );
    expect(messages[0].content).toEqual([
      { type: "text", text: "Explain this screenshot." },
      { type: "image", source: { type: "data", mimeType: "image/png", value: Buffer.from("fake-image").toString("base64") } },
    ]);
    // The tutor runtime validates the run input against AG-UI's schema.
    expect(() => parseTutorRunInput({ threadId: "t", runId: "r", state: {}, messages, tools: [], context: [], forwardedProps: {} })).not.toThrow();
  });

  it("leaves images out with a note when the model cannot see them", async () => {
    const [message] = await normalizeCopilotMessagesWithAttachments(
      [userMessage("4", [
        { type: "text", text: "What does this show?" },
        { type: "image", source: dataSource("fake-image", "image/png"), metadata: { filename: "screen.png" } },
      ])],
      textOnly,
    );
    const json = JSON.stringify(message.content);
    expect(json).toContain("cannot view images");
    expect(json).toContain("screen.png");
    expect(json).toContain("What does this show?");
    expect(json).not.toContain('"image"');
  });

  it("names an unsupported file type instead of failing the turn", async () => {
    const [message] = await normalizeCopilotMessagesWithAttachments(
      [userMessage("5", [
        { type: "text", text: "Read this archive." },
        { type: "document", source: dataSource("bad", "application/zip"), metadata: { filename: "bad.zip" } },
      ])],
      vision,
    );
    expect(JSON.stringify(message.content)).toContain("Could not read: bad.zip");
  });

  it("loads uploaded attachments by reference, for their owner only", async () => {
    const loadAttachments = vi.fn(async (_ownerId: string, _ids: string[]) =>
      new Map([
        [ATT_DOC, stored(ATT_DOC, "notes.md", "text/markdown", "Referenced worksheet")],
        [ATT_IMG, stored(ATT_IMG, "plot.png", "image/png", "png-bytes")],
      ]),
    );
    const [message] = await normalizeCopilotMessagesWithAttachments(
      [userMessage("6", [
        { type: "text", text: "Use these." },
        { type: "document", source: { type: "url", value: `/api/chat-attachments/${ATT_DOC}` }, metadata: { filename: "notes.md" } },
        { type: "image", source: { type: "url", value: `/api/chat-attachments/${ATT_IMG}`, mimeType: "image/png" }, metadata: { filename: "plot.png" } },
      ])],
      vision,
      { ownerId: "owner-1", loadAttachments },
    );
    expect(loadAttachments).toHaveBeenCalledWith("owner-1", [ATT_DOC, ATT_IMG]);
    const json = JSON.stringify(message.content);
    expect(json).toContain("Referenced worksheet");
    expect(json).toContain(Buffer.from("png-bytes").toString("base64"));
    expect(json).not.toContain("/api/chat-attachments/");
  });

  it("notes an attachment that is no longer available instead of failing", async () => {
    const [message] = await normalizeCopilotMessagesWithAttachments(
      [userMessage("7", [
        { type: "text", text: "Earlier file" },
        { type: "document", source: { type: "url", value: `/api/chat-attachments/${ATT_GONE}` }, metadata: { filename: "old.pdf" } },
      ])],
      vision,
      { ownerId: "owner-1", loadAttachments: async () => new Map() },
    );
    expect(JSON.stringify(message.content)).toContain("Attachment no longer available: old.pdf");
    expect(JSON.stringify(message.content)).toContain("Earlier file");
  });

  it("does not resolve references without an owner", async () => {
    const loadAttachments = vi.fn(async () => new Map());
    const [message] = await normalizeCopilotMessagesWithAttachments(
      [userMessage("8", [
        { type: "text", text: "x" },
        { type: "document", source: { type: "url", value: `/api/chat-attachments/${ATT_DOC}` }, metadata: { filename: "notes.md" } },
      ])],
      vision,
      { loadAttachments },
    );
    expect(loadAttachments).not.toHaveBeenCalled();
    expect(JSON.stringify(message.content)).toContain("no longer available");
  });
});

describe("attachment expansion limits", () => {
  it("reads a message's first five files and names the rest, without failing the turn", async () => {
    const loadAttachments = vi.fn(async (_owner: string, ids: string[]) =>
      new Map(ids.map((id) => [id, stored(id, `${id}.md`, "text/markdown", `text of ${id}`)])),
    );
    const parts = Array.from({ length: 7 }, (_, n) => ref(attId(n), `f${n}.md`));
    const [message] = await normalizeCopilotMessagesWithAttachments(
      [userMessage("m", [{ type: "text", text: "x" }, ...parts])],
      textOnly,
      { ownerId: "o", loadAttachments },
    );
    const loaded = new Set((loadAttachments.mock.calls as unknown as [string, string[]][]).flatMap(([, ids]) => ids));
    expect([...loaded].sort()).toEqual([0, 1, 2, 3, 4].map(attId).sort());
    const text = JSON.stringify(message.content);
    expect(text).toContain("Only the first 5 files of a message are read");
    expect(text).toContain("not read: f5.md, f6.md");
  });

  it("a rejected-size or over-count message earlier in the thread never blocks later turns", async () => {
    const loadAttachmentInfo = vi.fn(async (_owner: string, ids: string[]) =>
      new Map(ids.map((id) => [id, { id, fileName: `${id}.png`, mimeType: "image/png", byteLength: 9 * 1024 * 1024 }])),
    );
    const bytes = vi.fn(async (_owner: string, ids: string[]) => new Map(ids.map((id) => [id, stored(id, `${id}.png`, "image/png", "png")])));
    const result = await normalizeCopilotMessagesWithAttachments(
      [
        userMessage("1", [{ type: "text", text: "six photos" }, ...[0, 1, 2, 3, 4, 5].map((n) => ref(attId(n), `p${n}.png`, "image"))]),
        { id: "a1", role: "assistant", content: "" },
        userMessage("2", [{ type: "text", text: "sorry, just answer this" }]),
      ],
      vision,
      { ownerId: "o", loadAttachments: bytes, loadAttachmentInfo },
    );
    expect(result).toHaveLength(3);
    expect(bytes).not.toHaveBeenCalled();
  });

  it("keeps document text storable: UTF-16 files, NUL characters, and clipping inside an emoji", async () => {
    const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("Hello from UTF-16", "utf16le")]);
    const nul = Buffer.from("before\u0000after", "utf8");
    const emoji = Buffer.from(`${"a".repeat(MAX_CHARS_PER_DOCUMENT - 1)}😀tail`, "utf8");
    const files: Record<string, Buffer> = { [attId(91)]: utf16, [attId(92)]: nul, [attId(93)]: emoji };
    const loadAttachments = vi.fn(async (_owner: string, ids: string[]) =>
      new Map(ids.map((id) => [id, { ...stored(id, `${id}.txt`, "text/plain", ""), bytes: files[id], byteLength: files[id].length }])),
    );
    const messages = [
      userMessage("m1", [{ type: "text", text: "read these" }, ref(attId(91), "u16.txt"), ref(attId(92), "nul.txt"), ref(attId(93), "emoji.txt")]),
      { id: "a1", role: "assistant", content: "ok" },
      userMessage("m2", [{ type: "text", text: "and now a plain question" }]),
    ];
    const result = await normalizeCopilotMessagesWithAttachments(messages, textOnly, { ownerId: "o", loadAttachments });
    const text = JSON.stringify(result);
    expect(text).toContain("Hello from UTF-16");
    expect(text).toContain("beforeafter");
    expect(text.includes("\\u0000")).toBe(false);
    for (const message of result) {
      for (const part of (Array.isArray(message.content) ? message.content : [])) {
        if (typeof (part as { text?: unknown }).text === "string") expect((part as { text: string }).text.isWellFormed()).toBe(true);
      }
    }
  });

  it("reads a document the same from cache as on first read, even when clipping lands inside an emoji", async () => {
    const id = attId(77);
    const text = `${"a".repeat(MAX_CHARS_PER_DOCUMENT)}😀 more`;
    const loadAttachments = vi.fn(async (_owner: string, ids: string[]) => new Map(ids.map((entry) => [entry, stored(entry, `${entry}.txt`, "text/plain", text)])));
    const messages = [userMessage("m", [{ type: "text", text: "read" }, ref(id, "emoji.txt")])];
    const cold = await normalizeCopilotMessagesWithAttachments(messages, textOnly, { ownerId: "o", loadAttachments });
    const warm = await normalizeCopilotMessagesWithAttachments(messages, textOnly, { ownerId: "o", loadAttachments });
    expect(JSON.stringify(warm)).toBe(JSON.stringify(cold));
    expect(JSON.stringify(cold)).toContain("Content was truncated");
  });

  it("includes the same documents whether or not their text is cached", async () => {
    const ids = [60, 61, 62, 63, 64].map(attId);
    const loadAttachmentInfo = vi.fn(async (_owner: string, wanted: string[]) =>
      new Map(wanted.map((id) => [id, { id, fileName: `${id}.pdf`, mimeType: "text/markdown", byteLength: 9 * 1024 * 1024 }])),
    );
    const loadAttachments = vi.fn(async (_owner: string, wanted: string[]) =>
      new Map(wanted.map((id) => [id, stored(id, `${id}.pdf`, "text/markdown", `short text of ${id}`)])),
    );
    const messages = ids.flatMap((id, n) => [
      userMessage(`u${n}`, [{ type: "text", text: `file ${n}` }, ref(id, `${id}.pdf`)]),
      { id: `a${n}`, role: "assistant", content: "ok" },
    ]);
    const options = { ownerId: "o", loadAttachments, loadAttachmentInfo };
    const cold = await normalizeCopilotMessagesWithAttachments(messages, textOnly, options);
    const warm = await normalizeCopilotMessagesWithAttachments(messages, textOnly, options);
    expect(JSON.stringify(warm)).toBe(JSON.stringify(cold));
    expect(JSON.stringify(cold)).toContain("Not included this turn");
  });

  it("names a document the message's character budget leaves out", async () => {
    const big = "y".repeat(MAX_CHARS_PER_DOCUMENT);
    const loadAttachments = vi.fn(async (_owner: string, ids: string[]) =>
      new Map(ids.map((id) => [id, stored(id, `${id}.md`, "text/markdown", big)])),
    );
    const [message] = await normalizeCopilotMessagesWithAttachments(
      [userMessage("m", [{ type: "text", text: "four long files" }, ...[80, 81, 82, 83].map((n) => ref(attId(n), `long${n}.md`))])],
      textOnly,
      { ownerId: "o", loadAttachments },
    );
    const text = JSON.stringify(message.content);
    expect(text).toContain("Not included this turn");
    expect(text).toContain(`${attId(83)}.md`);
  });

  it("an unreadable document is named, not fatal", async () => {
    const loadAttachments = vi.fn(async (_owner: string, ids: string[]) =>
      new Map(ids.map((id) => [id, stored(id, "broken.pdf", "application/pdf", "%PDF-1.4 not really a pdf")])),
    );
    const [message] = await normalizeCopilotMessagesWithAttachments(
      [userMessage("m", [{ type: "text", text: "read this" }, ref(attId(90), "broken.pdf")])],
      textOnly,
      { ownerId: "o", loadAttachments },
    );
    expect(JSON.stringify(message.content)).toContain("Could not read: broken.pdf");
  });

  it("loads each referenced attachment once, however often it is repeated", async () => {
    const loadAttachments = vi.fn(async (_owner: string, ids: string[]) =>
      new Map(ids.map((id) => [id, stored(id, "notes.md", "text/markdown", "Shared notes")])),
    );
    const repeated = Array.from({ length: 5 }, () => ref(ATT_DOC, "notes.md"));
    const history = Array.from({ length: 40 }, (_, n) => userMessage(`h${n}`, [{ type: "text", text: `q${n}` }, ...repeated]));
    const messages = await normalizeCopilotMessagesWithAttachments(history, textOnly, { ownerId: "o", loadAttachments });
    for (const call of loadAttachments.mock.calls) expect(call[1]).toEqual([ATT_DOC]);
    expect(JSON.stringify(messages.at(-1)!.content)).toContain("Shared notes");
    // Expanded once, at its newest occurrence; earlier ones are a short note.
    const expanded = messages.filter((message) => JSON.stringify((message as { content: unknown }).content).includes("Shared notes"));
    expect(expanded).toHaveLength(1);
    expect(JSON.stringify(messages[0].content)).toContain("shared again later");
  });

  it("keeps the expanded conversation bounded however many messages repeat a document", async () => {
    const longText = "Ω".repeat(12_000);
    const loadAttachments = vi.fn(async (_owner: string, ids: string[]) =>
      new Map(ids.map((id) => [id, stored(id, `${id}.md`, "text/markdown", longText)])),
    );
    const repeatedHistory = Array.from({ length: 4_000 }, (_, n) => userMessage(`r${n}`, [{ type: "text", text: `q${n}` }, ref(ATT_DOC, "notes.md")]));
    const repeated = await normalizeCopilotMessagesWithAttachments(repeatedHistory, textOnly, { ownerId: "o", loadAttachments });
    expect(JSON.stringify(repeated).length).toBeLessThan(2_000_000);

    // Distinct documents share one request-wide text budget, newest first.
    const distinct = Array.from({ length: MAX_REFERENCED_ATTACHMENTS_PER_REQUEST }, (_, n) => userMessage(`d${n}`, [{ type: "text", text: `q${n}` }, ref(attId(n), `f${n}.md`)]));
    const bounded = await normalizeCopilotMessagesWithAttachments(distinct, textOnly, { ownerId: "o", loadAttachments });
    const carried = JSON.stringify(bounded).split("Ω").length - 1;
    expect(carried).toBeLessThanOrEqual(MAX_DOCUMENT_CHARS_PER_REQUEST);
    expect(JSON.stringify(bounded.at(-1)!.content)).toContain(longText);
    expect(JSON.stringify(bounded[0].content)).toContain("conversation attachment limit");
  });

  it("sends a repeated image once, and refuses a latest message over the per-message size", async () => {
    const loadAttachments = vi.fn(async (_owner: string, ids: string[]) =>
      new Map(ids.map((id) => [id, stored(id, "plot.png", "image/png", "png-bytes")])),
    );
    const [message] = await normalizeCopilotMessagesWithAttachments(
      [userMessage("1", [{ type: "text", text: "look" }, ...Array.from({ length: 5 }, () => ref(ATT_IMG, "plot.png", "image"))])],
      vision,
      { ownerId: "o", loadAttachments },
    );
    expect((message as { content: { type: string }[] }).content.filter((part) => part.type === "image")).toHaveLength(1);

    const loadAttachmentInfo = vi.fn(async (_owner: string, ids: string[]) =>
      new Map(ids.map((id) => [id, { id, fileName: `${id}.png`, mimeType: "image/png", byteLength: 9 * 1024 * 1024 }])),
    );
    const bytes = vi.fn(async (_owner: string, ids: string[]) => new Map(ids.map((id) => [id, stored(id, `${id}.png`, "image/png", "png")])));
    const [photos] = await normalizeCopilotMessagesWithAttachments(
      [userMessage("1", [{ type: "text", text: "three photos" }, ...[0, 1, 2].map((n) => ref(attId(n), `p${n}.png`, "image"))])],
      vision,
      { ownerId: "o", loadAttachments: bytes, loadAttachmentInfo },
    );
    // The first two fit in 20 MB; the third is named and its bytes never load.
    expect((bytes.mock.calls as unknown as [string, string[]][]).flatMap(([, ids]) => ids).sort()).toEqual([attId(0), attId(1)].sort());
    expect((photos as { content: { type: string }[] }).content.filter((part) => part.type === "image")).toHaveLength(2);
    expect(JSON.stringify(photos.content)).toContain(`past the 20 MB per-message limit were not read: ${attId(2)}.png`);
  });

  it("expands only the newest distinct attachments of a long conversation", async () => {
    const total = MAX_REFERENCED_ATTACHMENTS_PER_REQUEST + 3;
    const loadAttachments = vi.fn(async (_owner: string, ids: string[]) =>
      new Map(ids.map((id) => [id, stored(id, `${id}.md`, "text/markdown", `text of ${id}`)])),
    );
    const history = Array.from({ length: total }, (_, n) => userMessage(`h${n}`, [{ type: "text", text: `q${n}` }, ref(attId(n), `f${n}.md`)]));
    const messages = await normalizeCopilotMessagesWithAttachments(history, textOnly, { ownerId: "o", loadAttachments });
    const loaded = new Set(loadAttachments.mock.calls.flatMap((call) => call[1]));
    expect(loaded.size).toBe(MAX_REFERENCED_ATTACHMENTS_PER_REQUEST);
    expect(loaded.has(attId(0))).toBe(false);
    expect(loaded.has(attId(total - 1))).toBe(true);
    expect(JSON.stringify(messages[0].content)).toContain("conversation attachment limit");
  });

  it("stops reading bytes at the per-request budget", async () => {
    // Three files a third of the budget each (each message within its own
    // 20 MB limit): the oldest no longer fits.
    const big = Math.floor(MAX_LOADED_ATTACHMENT_BYTES_PER_REQUEST / 3) + 1;
    const loadAttachmentInfo = vi.fn(async (_owner: string, ids: string[]) =>
      new Map(ids.map((id) => [id, { id, fileName: `${id}.pdf`, mimeType: "text/plain", byteLength: big }])),
    );
    const loadAttachments = vi.fn(async (_owner: string, ids: string[]) =>
      new Map(ids.map((id) => [id, stored(id, `${id}.pdf`, "text/plain", "small text")])),
    );
    const history = [0, 1, 2].map((n) => userMessage(`h${n}`, [{ type: "text", text: `q${n}` }, ref(attId(n), `f${n}.txt`)]));
    const messages = await normalizeCopilotMessagesWithAttachments(history, textOnly, { ownerId: "o", loadAttachments, loadAttachmentInfo });
    expect(loadAttachments).toHaveBeenCalledTimes(1);
    expect(loadAttachments.mock.calls[0][1]).toEqual([attId(2), attId(1)]);
    expect(JSON.stringify(messages[0].content)).toContain("attachment limit");
  });

  it("reads uploaded document text once per instance", async () => {
    const loadAttachments = vi.fn(async (_owner: string, ids: string[]) =>
      new Map(ids.map((id) => [id, stored(id, "notes.md", "text/markdown", "Cached worksheet")])),
    );
    const loadAttachmentInfo = vi.fn(async (_owner: string, ids: string[]) =>
      new Map(ids.map((id) => [id, { id, fileName: "notes.md", mimeType: "text/markdown", byteLength: 16 }])),
    );
    const turn = [userMessage("1", [{ type: "text", text: "read" }, ref(ATT_DOC, "notes.md")])];
    await normalizeCopilotMessagesWithAttachments(turn, textOnly, { ownerId: "o", loadAttachments, loadAttachmentInfo });
    const [again] = await normalizeCopilotMessagesWithAttachments(turn, textOnly, { ownerId: "o", loadAttachments, loadAttachmentInfo });
    expect(loadAttachments).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(again.content)).toContain("Cached worksheet");
  });

  it("sends image bytes only with the latest learner message", async () => {
    const loadAttachments = vi.fn(async (_owner: string, ids: string[]) =>
      new Map(ids.map((id) => [id, stored(id, `${id}.png`, "image/png", `bytes-${id}`)])),
    );
    const messages = await normalizeCopilotMessagesWithAttachments(
      [
        userMessage("1", [{ type: "text", text: "first" }, ref(attId(1), "old.png", "image")]),
        assistantMessage("2", "I see a plot."),
        userMessage("3", [{ type: "text", text: "and this" }, ref(attId(2), "new.png", "image")]),
      ],
      vision,
      { ownerId: "o", loadAttachments },
    );
    const bytesCalls = loadAttachments.mock.calls.filter((call) => call[1].length === 1);
    expect(bytesCalls.at(-1)![1]).toEqual([attId(2)]);
    expect(JSON.stringify(messages[0].content)).toContain("earlier in this conversation");
    expect(JSON.stringify(messages[0].content)).not.toContain('"image"');
    expect(JSON.stringify(messages[2].content)).toContain(Buffer.from(`bytes-${attId(2)}`).toString("base64"));
  });

  it("never reads image bytes for a model that cannot see them", async () => {
    const loadAttachments = vi.fn(async () => new Map());
    const loadAttachmentInfo = vi.fn(async (_owner: string, ids: string[]) =>
      new Map(ids.map((id) => [id, { id, fileName: "shot.png", mimeType: "image/png", byteLength: 10 }])),
    );
    const [message] = await normalizeCopilotMessagesWithAttachments(
      [userMessage("1", [{ type: "text", text: "see" }, ref(ATT_IMG, "shot.png", "image")])],
      textOnly,
      { ownerId: "o", loadAttachments, loadAttachmentInfo },
    );
    expect(loadAttachments).not.toHaveBeenCalled();
    expect(JSON.stringify(message.content)).toContain("cannot view images");
  });
});

describe("run envelope", () => {
  const input = { threadId: "t", runId: "r", messages: [{ id: "1", role: "user", content: "hi" }] };

  it("finds the run input inside the single-endpoint envelope", () => {
    const envelope = { method: "agent/run", params: { agentId: "primoria_tutor" }, body: input };
    expect(runInputOf(envelope)).toBe(input);
    expect(withRunMessages(envelope, [])).toEqual({ ...envelope, body: { ...input, messages: [] } });
  });

  it("reads a REST run input as is", () => {
    expect(runInputOf(input)).toBe(input);
    expect(withRunMessages(input, [])).toEqual({ ...input, messages: [] });
  });

  it("has no run input for a stop or info call", () => {
    expect(runInputOf({ method: "agent/stop", params: { agentId: "a", threadId: "t" } })).toBeNull();
    expect(runInputOf({ method: "info" })).toBeNull();
    expect(runInputOf(null)).toBeNull();
  });
});
