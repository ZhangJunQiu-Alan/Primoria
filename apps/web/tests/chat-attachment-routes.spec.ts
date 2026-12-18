import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  requireConfiguredAuthUser: vi.fn(),
  takeUpload: vi.fn(),
  insertChatAttachment: vi.fn(),
  getChatAttachment: vi.fn(),
  putUploadPart: vi.fn(),
}));

vi.mock("@/lib/auth/guard", () => ({ requireConfiguredAuthUser: state.requireConfiguredAuthUser }));
vi.mock("@/lib/uploads/parts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/uploads/parts")>()),
  takeUpload: state.takeUpload,
  putUploadPart: state.putUploadPart,
}));
vi.mock("@/lib/chat-attachments/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/chat-attachments/store")>()),
  insertChatAttachment: state.insertChatAttachment,
  getChatAttachment: state.getChatAttachment,
}));

const user = { id: "u1" };
const upload = { uploadId: "upload_aaaaaaaaaaaaaaaa", partCount: 1 };

function post(body: unknown) {
  return new Request("http://primoria.test/api/chat-attachments", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
  state.requireConfiguredAuthUser.mockResolvedValue({ denied: null, user });
});

describe("chat attachment routes", () => {
  it("turns a finished upload into an attachment reference", async () => {
    state.takeUpload.mockResolvedValue(new TextEncoder().encode("notes"));
    state.insertChatAttachment.mockResolvedValue({ id: "catt_x", url: "/api/chat-attachments/catt_x" });
    const { POST } = await import("@/app/api/chat-attachments/route");
    const response = await POST(post({ upload, fileName: "notes.md", mimeType: "" }));
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ url: "/api/chat-attachments/catt_x", mimeType: "text/markdown" });
    expect(state.insertChatAttachment).toHaveBeenCalledWith("u1", expect.objectContaining({ fileName: "notes.md", mimeType: "text/markdown" }));
  });

  it("refuses unsupported types before reading the upload", async () => {
    const { POST } = await import("@/app/api/chat-attachments/route");
    const response = await POST(post({ upload, fileName: "run.exe", mimeType: "application/x-msdownload" }));
    expect(response.status).toBe(415);
    expect(state.takeUpload).not.toHaveBeenCalled();
  });

  it("refuses an attachment over 10 MB", async () => {
    state.takeUpload.mockResolvedValue(new Uint8Array(10 * 1024 * 1024 + 1));
    const { POST } = await import("@/app/api/chat-attachments/route");
    const response = await POST(post({ upload, fileName: "big.pdf", mimeType: "application/pdf" }));
    expect(response.status).toBe(413);
    expect(state.insertChatAttachment).not.toHaveBeenCalled();
  });

  it("serves the owner's bytes with safe headers and hides others", async () => {
    state.getChatAttachment.mockImplementation(async (ownerId: string, id: string) =>
      ownerId === "u1" && id === "catt_x"
        ? { id, fileName: "plot 1.png", mimeType: "image/png", byteLength: 3, bytes: Buffer.from([1, 2, 3]) }
        : null,
    );
    const { GET } = await import("@/app/api/chat-attachments/[id]/route");
    const found = await GET(new Request("http://primoria.test/api/chat-attachments/catt_x"), { params: Promise.resolve({ id: "catt_x" }) });
    expect(found.status).toBe(200);
    expect(found.headers.get("content-type")).toBe("image/png");
    expect(found.headers.get("x-content-type-options")).toBe("nosniff");
    expect(found.headers.get("cache-control")).toBe("private, no-store");
    expect(found.headers.get("content-disposition")).toBe("inline; filename*=UTF-8''plot%201.png");
    expect(new Uint8Array(await found.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
    const missing = await GET(new Request("http://primoria.test/api/chat-attachments/catt_y"), { params: Promise.resolve({ id: "catt_y" }) });
    expect(missing.status).toBe(404);
  });

  it("stores upload parts and rejects bad part addresses", async () => {
    const { PUT } = await import("@/app/api/uploads/[uploadId]/parts/[index]/route");
    const ok = await PUT(
      new Request("http://primoria.test/api/uploads/x/parts/0", { method: "PUT", body: new Uint8Array([1, 2]) }),
      { params: Promise.resolve({ uploadId: upload.uploadId, index: "0" }) },
    );
    expect(ok.status).toBe(200);
    expect(state.putUploadPart).toHaveBeenCalledWith("u1", upload.uploadId, 0, new Uint8Array([1, 2]));
    for (const params of [{ uploadId: "../etc", index: "0" }, { uploadId: upload.uploadId, index: "-1" }, { uploadId: upload.uploadId, index: "1e3" }]) {
      const bad = await PUT(new Request("http://primoria.test/api/uploads/x/parts/0", { method: "PUT", body: new Uint8Array([1]) }), { params: Promise.resolve(params) });
      expect(bad.status).toBe(400);
    }
  });
});
