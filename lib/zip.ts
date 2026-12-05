// lib/zip.ts
// A ZIP writer: stored (uncompressed) entries, which every unzip tool and both
// Windows and macOS open natively. Photos and video are already compressed, so
// storing loses nothing.
//
// Two ways to use it:
//   zip(files)               small, in memory (tests, small bundles)
//   localHeader / centralDirectory
//                            the pieces, for a ZIP streamed into storage one
//                            file at a time across several function calls
//                            (lib/export-job.ts). Each file's CRC and size are
//                            known BEFORE its header is written, so no data
//                            descriptors are needed -- the form every tool
//                            reads. ZIP64 fields are added only where a size,
//                            offset or count needs them.

const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[n] = c >>> 0
  }
  return t
})()

/** Running CRC: start with crcStart(), feed crcUpdate(), finish with crcEnd(). */
export const crcStart = () => 0xffffffff
export function crcUpdate(c: number, buf: Uint8Array): number {
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return c >>> 0
}
export const crcEnd = (c: number) => (c ^ 0xffffffff) >>> 0

export function crc32(buf: Uint8Array): number {
  return crcEnd(crcUpdate(crcStart(), buf))
}

const MAX32 = 0xffffffff
const MAX16 = 0xffff

function dosTime(d: Date) {
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2)
  const date = ((Math.max(d.getFullYear(), 1980) - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()
  return { time, date }
}

export type ZipEntry = { name: string; crc: number; size: number; offset: number }

/** The bytes that go before a file's data. `size` and `crc` must already be known. */
export function localHeader(name: string, crc: number, size: number, when = new Date()): Buffer {
  const n = Buffer.from(name, "utf8")
  const big = size >= MAX32
  const extra = big ? Buffer.alloc(20) : Buffer.alloc(0)
  if (big) {
    extra.writeUInt16LE(0x0001, 0)
    extra.writeUInt16LE(16, 2)
    extra.writeBigUInt64LE(BigInt(size), 4)
    extra.writeBigUInt64LE(BigInt(size), 12)
  }
  const { time, date } = dosTime(when)
  const h = Buffer.alloc(30)
  h.writeUInt32LE(0x04034b50, 0)
  h.writeUInt16LE(big ? 45 : 20, 4)
  h.writeUInt16LE(0x0800, 6) // UTF-8 names
  h.writeUInt16LE(0, 8) // stored
  h.writeUInt16LE(time, 10)
  h.writeUInt16LE(date, 12)
  h.writeUInt32LE(crc >>> 0, 14)
  h.writeUInt32LE(big ? MAX32 : size, 18)
  h.writeUInt32LE(big ? MAX32 : size, 22)
  h.writeUInt16LE(n.length, 26)
  h.writeUInt16LE(extra.length, 28)
  return Buffer.concat([h, n, extra])
}

/** The central directory and end records, written after the last file. `start` is where it begins. */
export function centralDirectory(entries: ZipEntry[], start: number, when = new Date()): Buffer {
  const { time, date } = dosTime(when)
  const parts: Buffer[] = []
  for (const e of entries) {
    const n = Buffer.from(e.name, "utf8")
    const bigSize = e.size >= MAX32
    const bigOff = e.offset >= MAX32
    const fields: bigint[] = []
    if (bigSize) fields.push(BigInt(e.size), BigInt(e.size))
    if (bigOff) fields.push(BigInt(e.offset))
    const extra = Buffer.alloc(fields.length ? 4 + 8 * fields.length : 0)
    if (fields.length) {
      extra.writeUInt16LE(0x0001, 0)
      extra.writeUInt16LE(8 * fields.length, 2)
      fields.forEach((f, i) => extra.writeBigUInt64LE(f, 4 + 8 * i))
    }
    const h = Buffer.alloc(46)
    h.writeUInt32LE(0x02014b50, 0)
    h.writeUInt16LE(45, 4)
    h.writeUInt16LE(fields.length ? 45 : 20, 6)
    h.writeUInt16LE(0x0800, 8)
    h.writeUInt16LE(0, 10)
    h.writeUInt16LE(time, 12)
    h.writeUInt16LE(date, 14)
    h.writeUInt32LE(e.crc >>> 0, 16)
    h.writeUInt32LE(bigSize ? MAX32 : e.size, 20)
    h.writeUInt32LE(bigSize ? MAX32 : e.size, 24)
    h.writeUInt16LE(n.length, 28)
    h.writeUInt16LE(extra.length, 30)
    h.writeUInt32LE(bigOff ? MAX32 : e.offset, 42)
    parts.push(h, n, extra)
  }
  const cd = Buffer.concat(parts)
  const cdEnd = start + cd.length
  const need64 = entries.length >= MAX16 || start >= MAX32 || cd.length >= MAX32
  const tail: Buffer[] = []
  if (need64) {
    const z = Buffer.alloc(56)
    z.writeUInt32LE(0x06064b50, 0)
    z.writeBigUInt64LE(BigInt(44), 4)
    z.writeUInt16LE(45, 12)
    z.writeUInt16LE(45, 14)
    z.writeBigUInt64LE(BigInt(entries.length), 24)
    z.writeBigUInt64LE(BigInt(entries.length), 32)
    z.writeBigUInt64LE(BigInt(cd.length), 40)
    z.writeBigUInt64LE(BigInt(start), 48)
    const loc = Buffer.alloc(20)
    loc.writeUInt32LE(0x07064b50, 0)
    loc.writeBigUInt64LE(BigInt(cdEnd), 8)
    loc.writeUInt32LE(1, 16)
    tail.push(z, loc)
  }
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(need64 ? MAX16 : entries.length, 8)
  end.writeUInt16LE(need64 ? MAX16 : entries.length, 10)
  end.writeUInt32LE(need64 ? MAX32 : cd.length, 12)
  end.writeUInt32LE(need64 ? MAX32 : start, 16)
  return Buffer.concat([cd, ...tail, end])
}

/** A whole ZIP in memory. */
export function zip(files: Array<{ name: string; data: string | Uint8Array }>, now = new Date()): Buffer {
  const out: Buffer[] = []
  const entries: ZipEntry[] = []
  let offset = 0
  for (const f of files) {
    const data = typeof f.data === "string" ? Buffer.from(f.data, "utf8") : Buffer.from(f.data)
    const crc = crc32(data)
    const h = localHeader(f.name, crc, data.length, now)
    entries.push({ name: f.name, crc, size: data.length, offset })
    out.push(h, data)
    offset += h.length + data.length
  }
  out.push(centralDirectory(entries, offset, now))
  return Buffer.concat(out)
}

/** Rows to CSV. Columns are the union of keys; objects become JSON. Formula-leading cells are quoted safe. */
export function toCsv(rows: Array<Record<string, unknown>>): string {
  const cols: string[] = []
  for (const r of rows) for (const k of Object.keys(r)) if (!cols.includes(k)) cols.push(k)
  const cell = (v: unknown) => {
    if (v === null || v === undefined) return ""
    let s = typeof v === "object" ? JSON.stringify(v) : String(v)
    if (/^[=+\-@\t\r]/.test(s)) s = "'" + s
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
  }
  return "﻿" + [cols.join(","), ...rows.map(r => cols.map(c => cell(r[c])).join(","))].join("\r\n") + "\r\n"
}
