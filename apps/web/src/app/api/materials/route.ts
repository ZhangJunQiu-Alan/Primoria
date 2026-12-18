import { NextResponse } from "next/server";

import { requireConfiguredAuthUser } from "@/lib/auth/guard";
import { materialDigest, MaterialInputError, prepareMaterial, type MaterialInputErrorCode } from "@/lib/materials/ingest";
import { MAX_MATERIAL_FILE_BYTES, MAX_MATERIALS_PER_OWNER } from "@/lib/materials/limits";
import { ensureUnsortedFolder, getFolder } from "@/lib/materials/folders";
import { scheduleMaterialIndexing } from "@/lib/materials/semantic-index";
import { countMaterials, findMaterialByDigest, insertMaterial, listMaterials, MaterialFolderGoneError } from "@/lib/materials/store";
import { MATERIAL_ROLES, type MaterialRole } from "@/lib/materials/types";
import { isUploadReference } from "@/lib/uploads/limits";
import { takeUpload, UploadError } from "@/lib/uploads/parts";
import { withRequestBudget } from "@/lib/runtime/request-budget";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// Model calls and after() work run inside this invocation (Vercel Hobby cap).
export const maxDuration = 300;

// Multipart framing around one file; anything larger than file + slack is
// rejected before the body is parsed.
const MULTIPART_SLACK_BYTES = 64 * 1024;

const INPUT_ERROR_STATUS: Record<MaterialInputErrorCode, number> = {
  unsupported_type: 415,
  file_too_large: 413,
  empty_file: 400,
  parse_failed: 422,
  no_text: 422,
  too_short: 422,
  too_long: 413,
};

async function handleGet() {
  const { denied, user } = await requireConfiguredAuthUser("materials");
  if (denied || !user) return denied ?? NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  try {
    return NextResponse.json({ materials: await listMaterials(user.id) });
  } catch (error) {
    console.error("[materials] list failed", error);
    return NextResponse.json({ error: "Failed to load materials." }, { status: 503 });
  }
}

type IncomingMaterial = {
  fileName: string;
  mimeType: string;
  folderField: string | null;
  roleField: string | null;
  readBytes: () => Promise<Uint8Array>;
};

const TOO_LARGE = { error: "The file is larger than the 8 MB limit.", code: "file_too_large" } as const;

/** Either a JSON body naming a finished part upload (the browser's path: each
 * part fits the function body limit) or a multipart body with the file. */
async function readIncomingMaterial(request: Request, ownerId: string): Promise<IncomingMaterial | Response> {
  if (request.headers.get("content-type")?.includes("application/json")) {
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || !isUploadReference(body.upload) || typeof body.fileName !== "string") {
      return NextResponse.json({ error: "Expected an upload and a file name.", code: "invalid_upload" }, { status: 400 });
    }
    const upload = body.upload;
    return {
      fileName: body.fileName.slice(0, 255),
      mimeType: typeof body.mimeType === "string" ? body.mimeType : "",
      folderField: typeof body.folderId === "string" ? body.folderId : null,
      roleField: typeof body.role === "string" ? body.role : null,
      readBytes: () => takeUpload(ownerId, upload),
    };
  }

  const declaredLength = Number(request.headers.get("content-length") ?? "0");
  if (declaredLength > MAX_MATERIAL_FILE_BYTES + MULTIPART_SLACK_BYTES) return NextResponse.json(TOO_LARGE, { status: 413 });
  try {
    const form = await request.formData();
    const entry = form.get("file");
    if (!(entry instanceof File)) throw new Error("missing file field");
    return {
      fileName: entry.name,
      mimeType: entry.type,
      folderField: typeof form.get("folderId") === "string" ? String(form.get("folderId")) : null,
      roleField: typeof form.get("role") === "string" ? String(form.get("role")) : null,
      readBytes: async () => new Uint8Array(await entry.arrayBuffer()),
    };
  } catch {
    return NextResponse.json({ error: "Expected a multipart upload with one file.", code: "invalid_upload" }, { status: 400 });
  }
}

// Upload one material (optional "folderId" and "role"; default: the unsorted
// inbox, as a lecture). Text is extracted and chunked synchronously; only the
// text is stored, never the original bytes.
async function handlePost(request: Request) {
  const { denied, user } = await requireConfiguredAuthUser("materials");
  if (denied || !user) return denied ?? NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const incoming = await readIncomingMaterial(request, user.id);
  if (incoming instanceof Response) return incoming;
  const { folderField, roleField } = incoming;
  if (roleField !== null && !MATERIAL_ROLES.includes(roleField as MaterialRole)) {
    return NextResponse.json({ error: "Unknown material role.", code: "invalid_role" }, { status: 400 });
  }

  try {
    const bytes = await incoming.readBytes();
    if (bytes.byteLength > MAX_MATERIAL_FILE_BYTES) return NextResponse.json(TOO_LARGE, { status: 413 });
    if ((await countMaterials(user.id)) >= MAX_MATERIALS_PER_OWNER) {
      // Re-uploading a stored file stays idempotent at the cap (and retries
      // its indexing), without extracting it again.
      const existing = await findMaterialByDigest(user.id, materialDigest(bytes));
      if (existing) {
        scheduleMaterialIndexing(user.id, [existing.id]);
        return NextResponse.json({ material: existing, duplicate: true }, { status: 200 });
      }
      return NextResponse.json(
        { error: `You can keep up to ${MAX_MATERIALS_PER_OWNER} materials. Delete one to upload another.`, code: "quota_exceeded" },
        { status: 409 },
      );
    }
    const prepared = await prepareMaterial({ fileName: incoming.fileName, mimeType: incoming.mimeType, bytes });
    const folder = folderField ? await getFolder(user.id, folderField) : await ensureUnsortedFolder(user.id);
    if (!folder) return NextResponse.json({ error: "Folder not found" }, { status: 404 });
    const { material, duplicate } = await insertMaterial(user.id, prepared, {
      folderId: folder.id,
      role: (roleField as MaterialRole | null) ?? "lecture",
    });
    // Semantic index for course Tutor Q&A; best-effort after the response, and
    // a duplicate re-upload doubles as a retry for a previously failed pass.
    scheduleMaterialIndexing(user.id, [material.id]);
    return NextResponse.json({ material, duplicate }, { status: duplicate ? 200 : 201 });
  } catch (error) {
    if (error instanceof MaterialInputError) {
      return NextResponse.json({ error: error.message, code: error.code }, { status: INPUT_ERROR_STATUS[error.code] });
    }
    if (error instanceof UploadError) {
      return NextResponse.json({ error: error.message, code: error.code }, { status: 409 });
    }
    if (error instanceof MaterialFolderGoneError) return NextResponse.json({ error: "Folder not found" }, { status: 404 });
    console.error("[materials] upload failed", error);
    return NextResponse.json({ error: "Upload failed. Please retry." }, { status: 503 });
  }
}

// Model and media calls clamp to the time left in this invocation.
export const GET = withRequestBudget(handleGet);
export const POST = withRequestBudget(handlePost);
