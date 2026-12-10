// lib/debt/r2.ts
//
// Reading and writing the few R2 objects the Debt Pack touches: uploaded
// contracts, invoices and notices (main bucket, keys from lib/upload-key.ts),
// and the issued PDF (archive bucket, beside the audit archive copies).
//
// Bucket rules follow lib/audit/archive.ts exactly: the archive goes to
// CLOUDFLARE_R2_ARCHIVE_BUCKET when set, otherwise the main bucket. The main
// bucket defaults as the upload routes do (admin/rams, installer/variations).

import { GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3"

export const MAIN_BUCKET = process.env.CLOUDFLARE_R2_BUCKET || "vantro-photos"
export const ARCHIVE_BUCKET = process.env.CLOUDFLARE_R2_ARCHIVE_BUCKET || MAIN_BUCKET

export function r2Client(): S3Client | null {
  const account = process.env.CLOUDFLARE_ACCOUNT_ID
  const keyId = process.env.CLOUDFLARE_R2_ACCESS_KEY_ID
  const secret = process.env.CLOUDFLARE_R2_SECRET_ACCESS_KEY
  if (!account || !keyId || !secret) return null
  return new S3Client({
    region: "auto",
    endpoint: `https://${account}.eu.r2.cloudflarestorage.com`,
    credentials: { accessKeyId: keyId, secretAccessKey: secret },
  })
}

/** The issued Debt Pack PDF, in the pack's own archive prefix (see lib/audit/archive.ts). */
export function debtPackArchiveKey(companyId: string, reference: string): string {
  return `audit-archive/${companyId}/${reference}/debt-pack.pdf`
}

export async function putObject(args: {
  bucket: string
  key: string
  body: Uint8Array
  contentType: string
  metadata?: Record<string, string>
}): Promise<boolean> {
  const s3 = r2Client()
  if (!s3) return false
  try {
    await s3.send(new PutObjectCommand({
      Bucket: args.bucket,
      Key: args.key,
      Body: args.body,
      ContentType: args.contentType,
      Metadata: args.metadata,
    }))
    return true
  } catch (e: any) {
    console.error("[debt] R2 put failed", args.key, e?.message)
    return false
  }
}

/** The object's bytes, or null when storage is not configured or the read fails. Never throws. */
export async function getObject(key: string, bucket = MAIN_BUCKET): Promise<{ bytes: Uint8Array; contentType: string | null } | null> {
  const s3 = r2Client()
  if (!s3) return null
  try {
    const res = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }))
    if (!res.Body) return null
    const bytes = await res.Body.transformToByteArray()
    return { bytes, contentType: res.ContentType ?? null }
  } catch (e: any) {
    console.error("[debt] R2 get failed", key, e?.message)
    return null
  }
}
