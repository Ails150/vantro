// lib/debt/issue.ts
//
// Issue a Debt Pack: build the model, sign it, render it, archive it, register
// it. One reference, one signed manifest, one PDF whose SHA-256 is on the
// record.
//
// HOW IT VERIFIES. The manifest is an ordinary audit pack manifest
// (lib/audit/manifest.ts buildManifest) over the capture-time hashes of the
// invoices, payments and notices received on the job and of every file they
// cite, with two extra fields added BEFORE signing:
//
//   debt                 the snapshot (lib/debt/model.ts snapshot()): every
//                        figure, date and legal clause id the pack states
//   debtSnapshotSha256   SHA-256 of canonicalJson(debt)
//
// /verify checks the Ed25519 signature over canonicalJson(stored manifest), so
// the snapshot is covered without /verify knowing it exists, and recomputes the
// Merkle root from manifest.evidence.ids as for any pack. The PDF's own SHA-256
// is stored on the row (document_sha256) beside an archived copy.
//
// The manifest is round-tripped through JSON before it is signed, so what is
// signed is exactly what jsonb will hand back: an `undefined` anywhere in the
// snapshot would otherwise be signed as the text "undefined" and vanish on
// storage, and every pack would then fail /verify.
//
// APPENDICES. Each cited file is read back from R2 and hashed. A file that
// cannot be read, or whose bytes no longer match the hash recorded when it was
// uploaded, is NOT attached: the pack still lists it with its recorded hash
// (that is in the snapshot), so a reader sees what is missing rather than a
// substitute.

import crypto from "crypto"
import { buildManifest, canonicalJson, generatePackReference, signManifest, signingPublicKey, type EvidenceHashRow, type PackManifest } from "../audit/manifest"
import { DebtPackError } from "./errors"
import { loadDebtInput, verifyUrlFor } from "./load"
import { buildDebtModel, snapshot } from "./model"
import { renderDebtPackPdf, type Appendix, type PackIssue } from "./pack-pdf"
import { ARCHIVE_BUCKET, debtPackArchiveKey, getObject, putObject } from "./r2"
import { missingForIssue } from "./rows"

const EVIDENCE_SELECT = "id, entity_type, entity_id, storage_path, sha256, event, row_count"

function sha256Hex(data: Uint8Array | string): string {
  return crypto.createHash("sha256").update(data).digest("hex")
}

function contentTypeFor(key: string, stored: string | null): string {
  if (stored && /^(application\/pdf|image\/(jpeg|png))$/i.test(stored)) return stored.toLowerCase()
  if (/\.pdf$/i.test(key)) return "application/pdf"
  if (/\.png$/i.test(key)) return "image/png"
  if (/\.jpe?g$/i.test(key)) return "image/jpeg"
  return stored || "application/octet-stream"
}

export async function issueDebtPack(
  service: any,
  args: { companyId: string; jobId: string; userId: string; asOf: string },
): Promise<{ reference: string; pdf: Uint8Array; sha256: string }> {
  const { companyId, jobId, userId, asOf } = args

  // Refuse before creating anything: an evidence pack minted for a Debt Pack
  // that is then refused would be a pack nobody asked for.
  const pre = await loadDebtInput(service, companyId, jobId, asOf)
  if (!pre) throw new DebtPackError(404, "Not found")
  const missing = missingForIssue(pre.input)
  if (missing) throw new DebtPackError(409, missing)

  let loaded: Awaited<ReturnType<typeof loadDebtInput>>
  try {
    loaded = await loadDebtInput(service, companyId, jobId, asOf, { ensureAuditPack: true, generatedBy: userId })
  } catch (e: any) {
    throw new DebtPackError(503, e?.message || "The job's evidence pack could not be built.")
  }
  if (!loaded) throw new DebtPackError(404, "Not found")
  const again = missingForIssue(loaded.input)
  if (again) throw new DebtPackError(409, again)

  const { input, rows } = loaded
  const model = buildDebtModel(input)

  // --- Evidence the manifest covers ----------------------------------------
  const evidence: EvidenceHashRow[] = []
  const byType: Array<[string, string[]]> = [
    ["job_invoices", rows.invoices.map(r => r.id)],
    ["job_invoice_payments", rows.payments.map(r => r.id)],
    ["payment_notices_received", rows.notices.map(r => r.id)],
    ["payment_applications", rows.applications.map((r: any) => r.id)],
  ]
  for (const [type, ids] of byType) {
    if (!ids.length) continue
    const { data, error } = await service.from("evidence_hashes").select(EVIDENCE_SELECT)
      .eq("company_id", companyId).eq("entity_type", type).in("entity_id", ids)
    if (error) throw new Error(`evidence hashes (${type}): ${error.message}`)
    evidence.push(...((data || []) as EvidenceHashRow[]))
  }

  // Every file the pack cites, in appendix order.
  const files: Array<{ title: string; path: string; sha256: string }> = []
  if (rows.job.contract_file_path && rows.job.contract_file_sha256) {
    files.push({ title: "Signed contract or quote", path: rows.job.contract_file_path, sha256: rows.job.contract_file_sha256 })
  }
  for (const inv of rows.invoices) {
    if (inv.voided_at || !inv.file_path || !inv.file_sha256) continue
    files.push({ title: `Invoice ${inv.number}`, path: inv.file_path, sha256: inv.file_sha256 })
  }
  for (const n of rows.notices) {
    if (!n.file_path || !n.file_sha256) continue
    const app = rows.applications.find(a => a.id === n.application_id)
    const what = n.kind === "pay_less" ? "Pay less notice" : "Payment notice"
    files.push({ title: `${what} received ${n.received_on}${app ? `, application ${app.number}` : ""}`, path: n.file_path, sha256: n.file_sha256 })
  }
  // Voided invoices' files are not appended, but their hashes are still
  // covered: the void is part of the record.
  const paths = [...new Set([
    ...files.map(f => f.path),
    ...rows.invoices.filter(i => i.voided_at && i.file_path).map(i => i.file_path as string),
  ])]
  if (paths.length) {
    const { data, error } = await service.from("evidence_hashes").select(EVIDENCE_SELECT)
      .eq("company_id", companyId).eq("entity_type", "file").in("storage_path", paths)
    if (error) throw new Error(`evidence hashes (files): ${error.message}`)
    evidence.push(...((data || []) as EvidenceHashRow[]))
  }

  // --- Manifest, with the snapshot, signed ---------------------------------
  const generatedAt = new Date().toISOString()
  const reference = generatePackReference(new Date(generatedAt))
  const base = buildManifest({
    reference, companyId, jobId,
    viewType: "debt_pack",
    period: { from: null, to: asOf },
    generatedAt,
    generatedBy: userId,
    rows: evidence,
  })
  const debt = JSON.parse(JSON.stringify(snapshot(model)))
  const debtSnapshotSha256 = sha256Hex(canonicalJson(debt))
  const manifest = JSON.parse(JSON.stringify({ ...base, debt, debtSnapshotSha256 })) as PackManifest

  const signature = signManifest(manifest)
  const pub = signingPublicKey()
  const keyFingerprint = pub ? sha256Hex(Buffer.from(pub, "base64")) : null

  // --- Appendices ----------------------------------------------------------
  const appendices: Appendix[] = []
  for (const f of files) {
    const obj = await getObject(f.path)
    if (!obj) {
      console.error("[debt] appendix not readable; listed by hash only", f.path)
      continue
    }
    const sha = sha256Hex(obj.bytes)
    if (sha !== f.sha256) {
      console.error("[debt] appendix bytes do not match the recorded hash; not attached", f.path, sha, f.sha256)
      continue
    }
    appendices.push({ title: f.title, contentType: contentTypeFor(f.path, obj.contentType), bytes: obj.bytes, sha256: sha })
  }

  // --- Render, hash, archive, register --------------------------------------
  const issue: PackIssue = {
    reference,
    issuedAt: generatedAt,
    snapshotSha256: debtSnapshotSha256,
    merkleRoot: manifest.merkleRoot,
    signed: !!signature,
    evidenceCount: manifest.evidence.count,
    verifyUrl: verifyUrlFor(reference),
  }
  const pdf = await renderDebtPackPdf(model, issue, appendices)
  const documentSha256 = sha256Hex(pdf)

  // Archived before the row is written so the row never points at nothing.
  // A failed archive does not stop the pack (the same rule as
  // lib/audit/archive.ts): the row is written with no document_path, the
  // PDF's hash is still on record, and the failure is logged.
  const archiveKey = debtPackArchiveKey(companyId, reference)
  const archived = await putObject({
    bucket: ARCHIVE_BUCKET,
    key: archiveKey,
    body: pdf,
    contentType: "application/pdf",
    metadata: { "company-id": companyId, "job-id": jobId, "pack-reference": reference, sha256: documentSha256 },
  })
  if (!archived) console.error("[debt] Debt Pack PDF not archived", reference)

  const { error: insertErr } = await service.from("audit_packs").insert({
    company_id: companyId,
    job_id: jobId,
    period_from: null,
    period_to: asOf,
    generated_at: generatedAt,
    generated_by: userId,
    reference,
    view_type: "debt_pack",
    merkle_root: manifest.merkleRoot,
    signature,
    manifest,
    evidence_count: manifest.evidence.count,
    signing_key_sha256: keyFingerprint,
    document_sha256: documentSha256,
    document_path: archived ? archiveKey : null,
  })
  // Unlike an audit report, a Debt Pack whose reference does not resolve is
  // not worth handing over: it would be sent to a debtor quoting a check that
  // fails. Refuse.
  if (insertErr) {
    console.error("[debt] Debt Pack not registered", reference, insertErr.message)
    throw new DebtPackError(503, "The Debt Pack could not be registered, so it has not been issued. Try again.")
  }

  return { reference, pdf, sha256: documentSha256 }
}
