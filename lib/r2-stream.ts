// lib/r2-stream.ts
// Write a large object to R2 without holding it in memory: S3 multipart
// upload, 8 MB parts, SHA-256 computed on the way through. Used to copy video
// off Cloudflare Stream and to build the records download.
//
// MultipartWriter is the low-level piece: write() bytes in any sizes, then
// complete(). It can also be resumed across function calls (see state()),
// which is how an export bigger than one function's time limit is built.

import {
  S3Client,
  CreateMultipartUploadCommand,
  UploadPartCommand,
  CompleteMultipartUploadCommand,
  AbortMultipartUploadCommand,
  GetObjectCommand,
  PutObjectCommand,
  DeleteObjectCommand,
} from "@aws-sdk/client-s3"
import { createHash } from "crypto"

export const PART_BYTES = 8 * 1024 * 1024

let client: S3Client | null = null
export function r2(): S3Client {
  if (!client) {
    client = new S3Client({
      region: "auto",
      endpoint: `https://${process.env.CLOUDFLARE_ACCOUNT_ID}.eu.r2.cloudflarestorage.com`,
      credentials: {
        accessKeyId: process.env.CLOUDFLARE_R2_ACCESS_KEY_ID!,
        secretAccessKey: process.env.CLOUDFLARE_R2_SECRET_ACCESS_KEY!,
      },
    })
  }
  return client
}

export function bucket(): string {
  return process.env.CLOUDFLARE_R2_BUCKET!
}

export type WriterState = {
  key: string
  uploadId: string
  parts: Array<{ PartNumber: number; ETag: string }>
  /** Bytes written so far, including any still buffered. */
  written: number
}

export class MultipartWriter {
  private buf: Buffer[] = []
  private bufLen = 0
  constructor(public st: WriterState, private s3 = r2(), private b = bucket()) {}

  static async start(key: string, contentType: string): Promise<MultipartWriter> {
    const s3 = r2()
    const res = await s3.send(new CreateMultipartUploadCommand({ Bucket: bucket(), Key: key, ContentType: contentType }))
    return new MultipartWriter({ key, uploadId: res.UploadId!, parts: [], written: 0 }, s3)
  }

  async write(chunk: Uint8Array): Promise<void> {
    if (!chunk.length) return
    this.buf.push(Buffer.from(chunk))
    this.bufLen += chunk.length
    this.st.written += chunk.length
    while (this.bufLen >= PART_BYTES) await this.flushPart(PART_BYTES)
  }

  private async flushPart(size: number) {
    const all = Buffer.concat(this.buf)
    const body = all.subarray(0, size)
    const rest = all.subarray(size)
    this.buf = rest.length ? [Buffer.from(rest)] : []
    this.bufLen = rest.length
    const PartNumber = this.st.parts.length + 1
    const res = await this.s3.send(new UploadPartCommand({
      Bucket: this.b, Key: this.st.key, UploadId: this.st.uploadId, PartNumber, Body: body,
    }))
    this.st.parts.push({ PartNumber, ETag: res.ETag! })
  }

  /** After resuming from state(): put back the bytes that were buffered but not yet sent. */
  restore(pending: Uint8Array) {
    if (!pending.length) return
    this.buf = [Buffer.from(pending)]
    this.bufLen = pending.length
  }

  /**
   * Flush everything buffered as full parts and return what is left, which a
   * later call can write() again after resuming. Only whole parts are sent
   * mid-way: S3 refuses any part under 5 MB except the last.
   */
  pending(): Buffer {
    return Buffer.concat(this.buf)
  }

  async complete(): Promise<void> {
    if (this.bufLen > 0 || this.st.parts.length === 0) await this.flushPart(this.bufLen)
    await this.s3.send(new CompleteMultipartUploadCommand({
      Bucket: this.b, Key: this.st.key, UploadId: this.st.uploadId,
      MultipartUpload: { Parts: this.st.parts },
    }))
  }

  async abort(): Promise<void> {
    await this.s3.send(new AbortMultipartUploadCommand({ Bucket: this.b, Key: this.st.key, UploadId: this.st.uploadId })).catch(() => {})
  }
}

/** Copy a web stream (e.g. a fetch() body) into R2. Returns its size and SHA-256. */
export async function streamToR2(key: string, body: ReadableStream<Uint8Array>, contentType: string): Promise<{ bytes: number; sha256: string }> {
  const w = await MultipartWriter.start(key, contentType)
  const hash = createHash("sha256")
  try {
    const reader = body.getReader()
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      hash.update(value)
      await w.write(value)
    }
    await w.complete()
  } catch (err) {
    await w.abort()
    throw err
  }
  return { bytes: w.st.written, sha256: hash.digest("hex") }
}

/** Read an R2 object as a web stream, or null if it is not there. */
export async function readR2(key: string): Promise<{ body: ReadableStream<Uint8Array>; bytes: number } | null> {
  try {
    const res = await r2().send(new GetObjectCommand({ Bucket: bucket(), Key: key }))
    if (!res.Body) return null
    return { body: (res.Body as any).transformToWebStream(), bytes: Number(res.ContentLength || 0) }
  } catch (err: any) {
    if (err?.name === "NoSuchKey" || err?.$metadata?.httpStatusCode === 404) return null
    throw err
  }
}

export async function putSmall(key: string, body: string | Uint8Array, contentType: string): Promise<void> {
  await r2().send(new PutObjectCommand({ Bucket: bucket(), Key: key, Body: typeof body === "string" ? body : Buffer.from(body), ContentType: contentType }))
}

export async function getSmall(key: string): Promise<Buffer | null> {
  const r = await readR2(key)
  if (!r) return null
  return Buffer.from(await new Response(r.body).arrayBuffer())
}

export async function deleteKey(key: string): Promise<void> {
  await r2().send(new DeleteObjectCommand({ Bucket: bucket(), Key: key })).catch(() => {})
}
