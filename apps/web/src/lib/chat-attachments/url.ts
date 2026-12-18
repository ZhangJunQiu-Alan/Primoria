// Client-safe: how chat messages reference an uploaded attachment.

export const CHAT_ATTACHMENT_URL_PREFIX = "/api/chat-attachments/";

const ID_PATTERN = /^catt_[A-Za-z0-9_-]{20,40}$/;

export function isChatAttachmentId(value: string): boolean {
  return ID_PATTERN.test(value);
}

export function chatAttachmentUrl(id: string): string {
  return `${CHAT_ATTACHMENT_URL_PREFIX}${id}`;
}

/** The attachment id a message part's URL points at, or null for any other URL. */
export function chatAttachmentIdFromUrl(url: string): string | null {
  if (!url.startsWith(CHAT_ATTACHMENT_URL_PREFIX)) return null;
  const id = url.slice(CHAT_ATTACHMENT_URL_PREFIX.length);
  return isChatAttachmentId(id) ? id : null;
}
