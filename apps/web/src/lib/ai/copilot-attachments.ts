import {
  attachmentMetadata,
  buildAttachmentContextWithin,
  clipText,
  extractDocumentText,
  MAX_ATTACHMENT_COUNT,
  MAX_CHARS_PER_DOCUMENT,
  MAX_TOTAL_ATTACHMENT_BYTES,
  modelSupportsVision,
  processAttachments,
  type ProcessedAttachment,
} from "./attachments";
import type { ChatAttachment, TutorProviderSettings } from "./types";
import { chatAttachmentIdFromUrl } from "../chat-attachments/url";
import type { ChatAttachmentInfo, StoredChatAttachment } from "../chat-attachments/store";

export type LoadChatAttachments = (ownerId: string, ids: string[]) => Promise<Map<string, StoredChatAttachment>>;
export type LoadChatAttachmentInfo = (ownerId: string, ids: string[]) => Promise<Map<string, ChatAttachmentInfo>>;

export type NormalizeAttachmentOptions = {
  /** Owner of referenced attachments (/api/chat-attachments/<id> sources). */
  ownerId?: string;
  /** Loads bytes. Also used for names and sizes when no info loader is given. */
  loadAttachments?: LoadChatAttachments;
  loadAttachmentInfo?: LoadChatAttachmentInfo;
};

/** Distinct uploaded attachments one request expands (newest first). The
 * client sends the whole conversation every turn, so this bounds how much
 * history is re-read. */
export const MAX_REFERENCED_ATTACHMENTS_PER_REQUEST = 12;
/** Attachment bytes one request reads from the database. */
export const MAX_LOADED_ATTACHMENT_BYTES_PER_REQUEST = 2 * MAX_TOTAL_ATTACHMENT_BYTES;
/** Extracted document text one request carries in all, newest messages
 * first (one message carries at most 30,000 characters). */
export const MAX_DOCUMENT_CHARS_PER_REQUEST = 60_000;
/** Ceiling on a run input after attachments are expanded (it is parsed,
 * hashed and stored per run): one message's 20 MB of images as base64, plus
 * the conversation. */
export const MAX_EXPANDED_RUN_INPUT_CHARS = 30 * 1024 * 1024;

type CopilotSource = {
  type?: string;
  value?: string;
  mimeType?: string;
};

type CopilotContentPart = {
  type?: string;
  text?: string;
  source?: CopilotSource;
  metadata?: {
    filename?: string;
    [key: string]: unknown;
  };
};

type CopilotMessage = {
  id?: string;
  role?: string;
  content?: string | CopilotContentPart[];
  [key: string]: unknown;
};

// Extracted text of uploaded documents, by attachment id (attachments never
// change). Clipped to what the context uses, so the cache stays small; the
// truncation is recorded, not inferred from the clipped length. A first read
// uses the same entry, so a request reads the same whether cached or not.
const DOCUMENT_TEXT_CACHE_ENTRIES = 64;
type DocumentTextEntry = { text: string; truncated: boolean };
const documentTextCache = new Map<string, DocumentTextEntry>();

function cachedDocumentText(id: string) {
  const entry = documentTextCache.get(id);
  if (entry === undefined) return undefined;
  documentTextCache.delete(id);
  documentTextCache.set(id, entry);
  return entry;
}

function cacheDocumentText(id: string, text: string): DocumentTextEntry {
  const entry = { text: clipText(text, MAX_CHARS_PER_DOCUMENT), truncated: text.length > MAX_CHARS_PER_DOCUMENT };
  documentTextCache.set(id, entry);
  while (documentTextCache.size > DOCUMENT_TEXT_CACHE_ENTRIES) {
    documentTextCache.delete(documentTextCache.keys().next().value as string);
  }
  return entry;
}

/** Test hook. */
export function clearAttachmentTextCache() {
  documentTextCache.clear();
}

function mimeTypeFor(filename: string, fallback = "") {
  if (fallback) return fallback;
  const ext = filename.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] ?? "";
  if (ext === "png") return "image/png";
  if (ext === "jpg" || ext === "jpeg") return "image/jpeg";
  if (ext === "webp") return "image/webp";
  if (ext === "pdf") return "application/pdf";
  if (ext === "docx") return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
  if (ext === "md" || ext === "markdown") return "text/markdown";
  if (ext === "txt") return "text/plain";
  return "application/octet-stream";
}

function sizeFromBase64(value: string) {
  const cleaned = value.includes(",") ? value.slice(value.indexOf(",") + 1) : value;
  return Buffer.from(cleaned, "base64").length;
}

function isAttachmentPart(part: CopilotContentPart) {
  return Boolean(part && typeof part === "object" && part.source && typeof part.source === "object");
}

function referencedAttachmentId(part: CopilotContentPart): string | null {
  return part?.source?.type === "url" && part.source.value ? chatAttachmentIdFromUrl(part.source.value) : null;
}

function partName(part: CopilotContentPart, index: number) {
  return part.metadata?.filename || `attachment-${index + 1}`;
}

function isImage(part: CopilotContentPart, mimeType: string) {
  return part.type === "image" || mimeType.startsWith("image/");
}

type AguiInputPart =
  | { type: "text"; text: string }
  | { type: "image"; source: { type: "data"; value: string; mimeType: string } };

function imagePart(dataUrl: string): AguiInputPart {
  const match = /^data:([^;,]+);base64,([\s\S]*)$/.exec(dataUrl);
  return { type: "image", source: { type: "data", mimeType: match?.[1] ?? "image/png", value: match?.[2] ?? "" } };
}

function extractPlainText(content: string | CopilotContentPart[] | undefined) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((part) => part?.type === "text")
    .map((part) => part.text ?? "")
    .filter(Boolean)
    .join("\n");
}

function quoted(names: string[]) {
  return names.map((name) => `"${name}"`).join(", ");
}

type Plan = {
  /** Referenced ids expanded this request, newest first. */
  included: Set<string>;
  /** Where each included id is expanded: its newest occurrence
   * (`messageIndex:partIndex`). Every other occurrence is a short note. */
  expandAt: Map<string, string>;
  info: Map<string, ChatAttachmentInfo>;
  bytes: Map<string, StoredChatAttachment>;
  /** Included but over the byte budget. */
  overBudget: Set<string>;
  /** Attachment parts not read (`messageIndex:partIndex`): beyond a
   * message's file count, or beyond the latest message's 20 MB. They are
   * named in a note instead, so the turn still goes through and a rejected
   * message never blocks the turns after it. */
  skippedParts: Map<string, "count" | "size">;
  /** Document text taken from the instance cache while planning (an entry
   * evicted later is still used). */
  documentText: Map<string, DocumentTextEntry>;
};

/**
 * Decide, before reading any bytes, which referenced attachments this request
 * expands: at most MAX_REFERENCED_ATTACHMENTS_PER_REQUEST distinct ones,
 * newest first; image bytes only for the latest user message and a model that
 * can see them; document bytes only when the text is not cached; and at most
 * MAX_LOADED_ATTACHMENT_BYTES_PER_REQUEST in all.
 */
async function planReferences(
  messages: CopilotMessage[],
  latestUserIndex: number,
  canSeeImages: () => boolean,
  options: NormalizeAttachmentOptions,
): Promise<Plan> {
  const plan: Plan = { included: new Set(), expandAt: new Map(), info: new Map(), bytes: new Map(), overBudget: new Set(), skippedParts: new Map(), documentText: new Map() };
  /** id → referenced as an image in the latest user message */
  const latestImages = new Set<string>();
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const content = messages[index]?.content;
    if (!Array.isArray(content)) continue;
    let ordinal = 0;
    for (const [partIndex, part] of content.entries()) {
      if (!isAttachmentPart(part)) continue;
      if (ordinal >= MAX_ATTACHMENT_COUNT) {
        plan.skippedParts.set(`${index}:${partIndex}`, "count");
        continue;
      }
      ordinal += 1;
      const id = referencedAttachmentId(part);
      if (!id) continue;
      if (index === latestUserIndex && part.type === "image") latestImages.add(id);
      if (plan.included.size < MAX_REFERENCED_ATTACHMENTS_PER_REQUEST) plan.included.add(id);
      if (plan.included.has(id) && !plan.expandAt.has(id)) plan.expandAt.set(id, `${index}:${partIndex}`);
    }
  }
  if (plan.included.size === 0 || !options.ownerId) {
    skipLatestMessageOverflow(messages, latestUserIndex, plan);
    return plan;
  }

  const loadInfo = options.loadAttachmentInfo
    ?? options.loadAttachments
    ?? (await import("../chat-attachments/store")).getChatAttachmentInfo;
  plan.info = await loadInfo(options.ownerId, [...plan.included]);
  // Sizes are known now: the latest message's files past 20 MB are not read,
  // and their bytes are never loaded.
  skipLatestMessageOverflow(messages, latestUserIndex, plan);
  const ids = [...plan.included];

  // What a request includes depends only on the files' sizes, never on
  // whether this instance has a document's text cached (the same request
  // must read the same everywhere); a cached text only saves the byte read.
  const needBytes: string[] = [];
  let budget = MAX_LOADED_ATTACHMENT_BYTES_PER_REQUEST;
  for (const id of ids) {
    const info = plan.info.get(id);
    if (!info) continue;
    const image = info.mimeType.startsWith("image/") || latestImages.has(id);
    if (image && !(latestImages.has(id) && canSeeImages())) continue;
    if (info.byteLength > budget) {
      plan.overBudget.add(id);
      continue;
    }
    budget -= info.byteLength;
    const cached = image ? undefined : cachedDocumentText(id);
    if (cached) plan.documentText.set(id, cached);
    else needBytes.push(id);
  }
  if (needBytes.length > 0) {
    const load = options.loadAttachments ?? (await import("../chat-attachments/store")).getChatAttachments;
    plan.bytes = await load(options.ownerId, needBytes);
  }
  return plan;
}

/** A file whose text cannot be extracted (a damaged PDF) is named in a note,
 * every turn, instead of failing the request: it stays in the conversation. */
const UNREADABLE = Symbol("unreadable");

async function referencedDocument(id: string, info: ChatAttachmentInfo, plan: Plan): Promise<ProcessedAttachment | null | typeof UNREADABLE> {
  let entry = plan.documentText.get(id);
  if (entry === undefined) {
    const stored = plan.bytes.get(id);
    if (!stored) return null;
    try {
      entry = cacheDocumentText(id, (await extractDocumentText({ name: info.fileName, mimeType: info.mimeType }, stored.bytes)).trim());
    } catch (error) {
      console.warn("[copilot-attachments] could not read a document", { id, error: error instanceof Error ? error.message : String(error) });
      return UNREADABLE;
    }
  }
  return {
    id,
    name: info.fileName,
    type: "document",
    mimeType: info.mimeType,
    size: info.byteLength,
    kind: "document",
    text: entry.text,
    truncated: entry.truncated,
  };
}

export async function normalizeCopilotMessagesWithAttachments(
  messages: CopilotMessage[] = [],
  settings: TutorProviderSettings = {},
  options: NormalizeAttachmentOptions = {},
) {
  let vision: boolean | undefined;
  const canSeeImages = () => (vision ??= modelSupportsVision(settings));
  const latestUserIndex = messages.findLastIndex((message) => message?.role === "user");
  const plan = await planReferences(messages, latestUserIndex, canSeeImages, options);

  // Newest messages first, so they get the request's document budget.
  let documentCharsLeft = MAX_DOCUMENT_CHARS_PER_REQUEST;
  const normalized: CopilotMessage[] = [];
  for (let messageIndex = messages.length - 1; messageIndex >= 0; messageIndex -= 1) {
    const message = messages[messageIndex];
    if (message?.role === "reasoning" || message?.role === "activity") continue;

    const role = message?.role === "developer" ? "system" : message?.role;
    const nextMessage = role === message?.role ? { ...message } : { ...message, role };
    const content = message?.content;

    if (!Array.isArray(content) || !content.some(isAttachmentPart)) {
      normalized.push(nextMessage);
      continue;
    }

    const isLatest = messageIndex === latestUserIndex;
    const missing: string[] = [];
    const notIncluded: string[] = [];
    const sharedLater: string[] = [];
    const unseenImages: string[] = [];
    const earlierImages: string[] = [];
    const overCount: string[] = [];
    const overSize: string[] = [];
    const unreadable: string[] = [];
    const processed: ProcessedAttachment[] = [];
    const inline: ChatAttachment[] = [];

    for (const [partIndex, part] of content.entries()) {
      if (!isAttachmentPart(part)) continue;
      const name = partName(part, partIndex);
      const referencedId = referencedAttachmentId(part);
      const skipped = plan.skippedParts.get(`${messageIndex}:${partIndex}`);
      if (skipped) {
        const label = (referencedId && plan.info.get(referencedId)?.fileName) || name;
        (skipped === "count" ? overCount : overSize).push(label);
        continue;
      }

      if (referencedId) {
        const info = plan.info.get(referencedId);
        if (!plan.included.has(referencedId) || plan.overBudget.has(referencedId)) {
          notIncluded.push(info?.fileName || name);
          continue;
        }
        if (!info) {
          missing.push(name);
          continue;
        }
        // One expansion per attachment: the newest occurrence carries it.
        const expandAt = plan.expandAt.get(referencedId);
        if (expandAt !== `${messageIndex}:${partIndex}`) {
          if (!expandAt?.startsWith(`${messageIndex}:`)) sharedLater.push(info.fileName);
          continue;
        }
        const mimeType = mimeTypeFor(info.fileName || name, info.mimeType);
        if (isImage(part, mimeType)) {
          if (!isLatest) earlierImages.push(info.fileName);
          else if (!canSeeImages()) unseenImages.push(info.fileName);
          else {
            const stored = plan.bytes.get(referencedId);
            if (!stored) missing.push(info.fileName);
            else processed.push({ ...attachmentMetadata({ id: referencedId, name: info.fileName, type: "image", mimeType, size: info.byteLength, base64Text: "" }), kind: "image", dataUrl: `data:${mimeType};base64,${stored.bytes.toString("base64")}` });
          }
          continue;
        }
        const document = await referencedDocument(referencedId, { ...info, mimeType }, plan);
        if (document === UNREADABLE) unreadable.push(info.fileName);
        else if (document) processed.push(document);
        else missing.push(info.fileName);
        continue;
      }

      // Inline data (older clients): already inside the request body.
      const source = part.source;
      if (source?.type !== "data" || !source.value) continue;
      const mimeType = mimeTypeFor(name, source.mimeType);
      const type = isImage(part, mimeType) ? "image" : "document";
      if (type === "image" && !isLatest) {
        earlierImages.push(name);
        continue;
      }
      if (type === "image" && !canSeeImages()) {
        unseenImages.push(name);
        continue;
      }
      inline.push({ id: `${name}-${partIndex}`, name, type, mimeType, size: sizeFromBase64(source.value), base64Text: source.value });
    }

    // One at a time: an unsupported or damaged file is named, not fatal.
    for (const attachment of inline) {
      try {
        processed.push(...(await processAttachments([attachment], settings)));
      } catch {
        unreadable.push(attachment.name);
      }
    }

    const documents = processed.filter((attachment) => attachment.kind === "document");
    const documentContext = buildAttachmentContextWithin(documents, documentCharsLeft);
    documentCharsLeft -= documentContext.usedChars;
    notIncluded.push(...documentContext.omitted);

    const notes = [
      overCount.length > 0 ? `[Only the first ${MAX_ATTACHMENT_COUNT} files of a message are read; not read: ${overCount.join(", ")}. Tell the learner briefly.]` : "",
      overSize.length > 0 ? `[Files past the 20 MB per-message limit were not read: ${overSize.join(", ")}. Tell the learner briefly.]` : "",
      missing.length > 0 ? `[Attachment no longer available: ${missing.join(", ")}]` : "",
      unreadable.length > 0 ? `[Could not read: ${unreadable.join(", ")} (damaged or unsupported file). Tell the learner briefly.]` : "",
      notIncluded.length > 0 ? `[Not included this turn (conversation attachment limit reached): ${notIncluded.join(", ")}]` : "",
      sharedLater.length > 0 ? `[${quoted(sharedLater)}: shared again later in this conversation; the content is with that message.]` : "",
      earlierImages.length > 0 ? `[The learner shared ${quoted(earlierImages)} earlier in this conversation; the image is not shown again.]` : "",
      // A model without vision still answers the text: the tutor can tell the
      // learner what it could not see.
      unseenImages.length > 0
        ? `[The learner attached ${quoted(unseenImages)}, but this tutor model cannot view images. Say so briefly and ask them to describe it or paste the text.]`
        : "",
    ].filter(Boolean);
    const context = [...notes, documentContext.text].filter(Boolean).join("\n\n");
    const text = extractPlainText(content);
    const textPart = context ? `${context}\n\nLearner message:\n${text}` : text;

    // AG-UI input parts (the run input is validated against AG-UI's schema):
    // documents travel as extracted text, images as inline data the agent
    // hands to the model.
    const images = processed.filter((attachment) => attachment.kind === "image");
    const parts: AguiInputPart[] = [
      { type: "text", text: textPart },
      ...images.map((image) => imagePart(image.dataUrl)),
    ];
    normalized.push({ ...nextMessage, content: parts });
  }

  return normalized.reverse();
}

/** The latest message's files are read in order up to the per-message
 * size limit, referenced and inline together; the rest are skipped (and
 * their bytes never loaded). Earlier messages are bounded by the request's
 * budgets instead: their images are never resent. */
function skipLatestMessageOverflow(messages: CopilotMessage[], latestUserIndex: number, plan: Plan) {
  const content = messages[latestUserIndex]?.content;
  if (!Array.isArray(content)) return;
  const counted = new Set<string>();
  let totalBytes = 0;
  for (const [partIndex, part] of content.entries()) {
    const key = `${latestUserIndex}:${partIndex}`;
    if (!isAttachmentPart(part) || plan.skippedParts.has(key)) continue;
    const id = referencedAttachmentId(part);
    let size = 0;
    if (id) {
      if (counted.has(id)) continue;
      counted.add(id);
      size = plan.info.get(id)?.byteLength ?? 0;
    } else if (part.source?.type === "data" && part.source.value) {
      size = sizeFromBase64(part.source.value);
    }
    if (totalBytes + size > MAX_TOTAL_ATTACHMENT_BYTES) {
      plan.skippedParts.set(key, "size");
      // Not expanded anywhere this request: older occurrences say so too.
      if (id) plan.included.delete(id);
      continue;
    }
    totalBytes += size;
  }
}
