// app/api/admin/debt/upload/route.ts
//
// POST multipart { file, kind: "contract" | "invoice" | "notice" } -> { path, sha256 }
//
// The same pattern as admin/rams: the bytes are hashed here, at the only
// moment they exist in this process, written to R2 under a key this route
// derives (lib/upload-key.ts), and the hash recorded in evidence_hashes. The
// path and hash are then cited by the job, invoice or notice row, and the
// write routes check that pair against evidence_hashes before storing it.

import { OWNER_ROLES } from "@/lib/company-context"
import { NextResponse } from "next/server"
import { recordFileHash, sha256Hex } from "@/lib/evidence"
import { checkUpload, uploadKey } from "@/lib/upload-key"
import { bad, debtCaller } from "@/lib/debt/http"
import { MAIN_BUCKET, putObject, r2Client } from "@/lib/debt/r2"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

const KINDS = new Set(["contract", "invoice", "notice"])
const TYPES = new Set(["application/pdf", "image/jpeg", "image/png"])
const MAX_BYTES = 20 * 1024 * 1024

export async function POST(request: Request) {
  const c = await debtCaller(OWNER_ROLES)
  if ("error" in c) return c.error
  const { companyId, ctx } = c

  const form = await request.formData().catch(() => null)
  if (!form) return bad("Expected a multipart upload.")
  const file = form.get("file")
  const kind = String(form.get("kind") || "")
  if (!KINDS.has(kind)) return bad("kind must be contract, invoice or notice.")
  if (!file || typeof file === "string") return bad("Attach a file.")

  const check = checkUpload(file.type, file.size)
  if (!check.ok) return bad(check.error, check.status)
  // jpg is a common alias of jpeg; store it as the standard type.
  const type = check.contentType === "image/jpg" ? "image/jpeg" : check.contentType
  if (!TYPES.has(type)) return bad("Upload a PDF, JPEG or PNG.", 415)
  if (file.size > MAX_BYTES) return bad("That file is too large. The limit is 20MB.", 413)

  if (!r2Client()) return NextResponse.json({ error: "File storage is not configured" }, { status: 500 })

  const bytes = Buffer.from(await file.arrayBuffer())
  const sha256 = sha256Hex(bytes)
  const path = uploadKey(companyId, type, "debt")

  const stored = await putObject({
    bucket: MAIN_BUCKET, key: path, body: bytes, contentType: type,
    metadata: { "company-id": companyId, kind, sha256 },
  })
  if (!stored) return NextResponse.json({ error: "The file could not be stored. Try again." }, { status: 502 })

  // Without its hash the file cannot be cited (the write routes check it), so
  // a missed hash is a failed upload, not a quiet success.
  const hashed = await recordFileHash({ companyId, storagePath: path, sha256, hashedBy: ctx.userId })
  if (!hashed) return NextResponse.json({ error: "The file could not be fingerprinted. Upload it again." }, { status: 500 })

  return NextResponse.json({ path, sha256 })
}
