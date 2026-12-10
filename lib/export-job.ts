// lib/export-job.ts
// "Download all records": one ZIP of everything a company has in Vantro --
// spreadsheets of every record AND every photo, receipt, document and video.
//
// A company may hold up to 100 GB, far more than one function call can move,
// so the ZIP is built in steps straight into our own storage (R2):
//   exports/<company>/<job>/status.json   progress, and where to carry on
//   exports/<company>/<job>/pending.bin    bytes written but not yet uploaded
//   exports/<company>/<job>/records.zip   the result
// Each step adds whole files until its time is up, then saves its place. Steps
// are run only by a cron every two minutes, never inside an admin's request;
// a lock in status.json stops two running at once. When it
// is done the admins are emailed, and the page offers a download link.
//
// Nothing is deleted on day 30 while a download is still being built
// (app/api/cron/cancelled-retention waits for it).

import { randomUUID } from "crypto"
import { getSignedUrl } from "@aws-sdk/s3-request-presigner"
import { GetObjectCommand } from "@aws-sdk/client-s3"
import { bucket, deleteKey, getSmall, MultipartWriter, putSmall, r2, readR2, type WriterState } from "@/lib/r2-stream"
import { centralDirectory, crcEnd, crcStart, crcUpdate, localHeader, toCsv, type ZipEntry } from "@/lib/zip"
import { collectCompanyKeys, listPrefix } from "@/lib/r2-purge"
import { companyStreamVideos, streamDownload } from "@/lib/stream-videos"

/** file name, table, columns. "*" where the whole row is the company's own record. */
export const SHEETS: Array<[string, string, string]> = [
  ["timesheets.csv", "signins", "*"],
  ["payroll-weeks.csv", "payroll_runs", "*"],
  ["payroll-exports.csv", "payroll_exports", "*"],
  ["pay-bonuses.csv", "pay_bonuses", "*"],
  ["expenses.csv", "expenses", "*"],
  ["leave.csv", "time_off_entries", "*"],
  ["leave-allowances.csv", "leave_allowances", "*"],
  ["workers.csv", "users", "id, name, email, role, is_active, created_at"],
  ["subcontractors.csv", "subcontractors", "*"],
  ["sites.csv", "sites", "*"],
  ["jobs.csv", "jobs", "*"],
  ["diary.csv", "diary_entries", "*"],
  ["qa-checks.csv", "qa_submissions", "*"],
  ["defects.csv", "defects", "*"],
  ["variations.csv", "variations", "*"],
  ["incidents.csv", "incidents", "*"],
  ["toolbox-talks.csv", "toolbox_talks", "*"],
  ["rams.csv", "rams_documents", "*"],
  ["walkthroughs.csv", "walkthroughs", "*"],
]

/** Never exported, whichever table they turn up in. */
const SECRET = /(hash|token|secret|password|^pin$|pin_)/i

type Item =
  | { kind: "csv"; name: string; table: string; cols: string }
  | { kind: "r2"; name: string; key: string }
  | { kind: "stream"; name: string; uid: string; tries: number }

export type ExportStatus = {
  id: string
  companyId: string
  companyName: string
  state: "building" | "ready" | "failed"
  createdAt: string
  updatedAt: string
  readyAt?: string
  lockedUntil: number
  items: Item[]
  /** false until the first build step has listed the files. Older downloads have no flag and were listed when started. */
  listed?: boolean
  cursor: number
  offset: number
  entries: ZipEntry[]
  writer: WriterState | null
  notes: string[]
  filesTotal: number
  filesDone: number
  error?: string
}

const dir = (companyId: string, id: string) => `exports/${companyId}/${id}`
const statusKey = (c: string, id: string) => `${dir(c, id)}/status.json`
const pendingKey = (c: string, id: string) => `${dir(c, id)}/pending.bin`
export const zipKey = (c: string, id: string) => `${dir(c, id)}/records.zip`

async function save(s: ExportStatus) {
  s.updatedAt = new Date().toISOString()
  await putSmall(statusKey(s.companyId, s.id), JSON.stringify(s), "application/json")
}

export async function loadExport(companyId: string, id: string): Promise<ExportStatus | null> {
  if (!/^[0-9a-f-]{36}$/.test(id)) return null
  const b = await getSmall(statusKey(companyId, id))
  return b ? (JSON.parse(b.toString("utf8")) as ExportStatus) : null
}

/** Every export a company has, newest first. */
export async function listExports(companyId: string): Promise<ExportStatus[]> {
  const keys = (await listPrefix(`exports/${companyId}/`)).filter(k => k.endsWith("/status.json"))
  const out: ExportStatus[] = []
  for (const k of keys) {
    const b = await getSmall(k)
    if (b) out.push(JSON.parse(b.toString("utf8")))
  }
  return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
}

export async function buildingExport(companyId: string): Promise<ExportStatus | null> {
  return (await listExports(companyId)).find(e => e.state === "building") || null
}

/** Remove an export's files. */
export async function removeExport(companyId: string, id: string) {
  for (const k of await listPrefix(`${dir(companyId, id)}/`)) await deleteKey(k)
}

/**
 * Start a new export, replacing any earlier finished ones (each can be up to
 * 100 GB). Only records that one was asked for, so the admin's request answers
 * at once: listing the files and building the ZIP both happen in
 * advanceExport, run by the cron (app/api/cron/export-worker), never inside a
 * customer's request. Building in a request, even after the response, slowed
 * every other request sharing that server.
 */
export async function startExport(service: any, companyId: string, companyName: string): Promise<ExportStatus> {
  const running = await buildingExport(companyId)
  if (running) return running
  for (const old of await listExports(companyId)) await removeExport(companyId, old.id)
  const now = new Date().toISOString()
  const s: ExportStatus = {
    id: randomUUID(), companyId, companyName, state: "building", createdAt: now, updatedAt: now,
    lockedUntil: 0, items: [], listed: false, cursor: 0, offset: 0, entries: [], writer: null, notes: [],
    filesTotal: 0, filesDone: 0,
  }
  await save(s)
  return s
}

/** Everything that goes in the ZIP: one spreadsheet per table, then every stored file and video. */
async function listItems(service: any, companyId: string): Promise<Item[]> {
  const items: Item[] = SHEETS.map(([name, table, cols]) => ({ kind: "csv" as const, name: `spreadsheets/${name}`, table, cols }))
  const keys = (await collectCompanyKeys(service, companyId)).filter(k => !k.startsWith("exports/"))
  for (const key of keys.sort()) items.push({ kind: "r2", name: `files/${key}`, key })
  // Videos still on Cloudflare Stream; ones already moved are in the keys above.
  const { data: moved } = await service.from("video_archives").select("stream_uid").eq("company_id", companyId)
  const movedSet = new Set((moved || []).map((m: any) => m.stream_uid))
  for (const v of await companyStreamVideos(service, companyId)) {
    if (!movedSet.has(v.uid)) items.push({ kind: "stream", name: `files/videos/${v.source}-${v.uid}.mp4`, uid: v.uid, tries: 0 })
  }
  return items
}

async function allRows(service: any, table: string, cols: string, companyId: string) {
  const out: any[] = []
  for (let from = 0; ; from += 1000) {
    const { data, error } = await service.from(table).select(cols).eq("company_id", companyId).range(from, from + 999)
    if (error) throw new Error(error.message)
    out.push(...(data || []))
    if (!data || data.length < 1000) break
  }
  return out.map(r => Object.fromEntries(Object.entries(r).filter(([k]) => !SECRET.test(k))))
}

/** Stream an R2 object through `each`. Returns false if it is not there. */
async function pipeR2(key: string, each: (b: Uint8Array) => Promise<void> | void): Promise<boolean> {
  const r = await readR2(key)
  if (!r) return false
  const reader = r.body.getReader()
  for (;;) {
    const { value, done } = await reader.read()
    if (done) return true
    await each(value)
  }
}

/**
 * Carry the export on for up to `budgetMs`. Safe to call at any time from
 * anywhere: it does nothing if another call holds the lock or it is finished.
 * `onReady` runs once, when the last step completes.
 */
export async function advanceExport(
  service: any,
  companyId: string,
  id: string,
  budgetMs: number,
  onReady?: (s: ExportStatus) => Promise<void>,
): Promise<ExportStatus | null> {
  const s = await loadExport(companyId, id)
  if (!s || s.state !== "building") return s
  if (s.lockedUntil > Date.now()) return s
  const started = Date.now()
  s.lockedUntil = started + budgetMs + 90_000
  await save(s)

  if (s.listed === false) {
    try {
      s.items = await listItems(service, companyId)
      s.filesTotal = s.items.length
      s.listed = true
      await save(s)
    } catch (err: any) {
      console.error(`[export] ${companyId}/${id} listing failed:`, err?.message || err)
      s.lockedUntil = 0
      s.error = String(err?.message || err).slice(0, 300)
      await save(s)
      return s
    }
  }

  const key = zipKey(companyId, id)
  let w: MultipartWriter
  if (s.writer) {
    w = new MultipartWriter(s.writer)
    w.restore((await getSmall(pendingKey(companyId, id))) || Buffer.alloc(0))
  } else {
    w = await MultipartWriter.start(key, "application/zip")
  }
  const write = async (b: Uint8Array) => { await w.write(b); s.offset += b.length }
  const addEntry = async (name: string, crc: number, size: number, body: (put: (b: Uint8Array) => Promise<void>) => Promise<void>) => {
    const offset = s.offset
    await write(localHeader(name, crc, size))
    await body(write)
    s.entries.push({ name, crc, size, offset })
  }

  try {
    while (s.cursor < s.items.length && Date.now() - started < budgetMs) {
      const it = s.items[s.cursor]
      if (it.kind === "csv") {
        try {
          const rows = await allRows(service, it.table, it.cols, companyId)
          const data = Buffer.from(toCsv(rows), "utf8")
          await addEntry(it.name, crcEnd(crcUpdate(crcStart(), data)), data.length, put => put(data))
          s.notes.push(`${it.name}: ${rows.length} rows`)
        } catch (e: any) {
          s.notes.push(`${it.name}: could not be read (${e?.message || e}). Download again to retry.`)
        }
      } else if (it.kind === "r2") {
        // Two reads: the first for the CRC and size, so the header can be
        // written before the data -- the ZIP form every tool opens.
        let c = crcStart(), size = 0
        const found = await pipeR2(it.key, b => { c = crcUpdate(c, b); size += b.length })
        if (!found) s.notes.push(`${it.name}: missing from storage`)
        else await addEntry(it.name, crcEnd(c), size, async put => { await pipeR2(it.key, put) })
      } else {
        const dl = await streamDownload(it.uid)
        if (dl.status === "preparing" && it.tries < 20) {
          // Stream is still making the MP4. Try it again at the end.
          it.tries++
          s.items.push(it)
          s.items.splice(s.cursor, 1)
          continue
        }
        if (dl.status !== "ready") {
          s.notes.push(`${it.name}: Cloudflare could not provide this video${dl.status === "failed" ? ` (${dl.why})` : ""}`)
        } else {
          // Through a temporary copy, so it can be read twice like any other file.
          const tmp = `${dir(companyId, id)}/tmp-${it.uid}.mp4`
          const res = await fetch(dl.url)
          if (!res.ok || !res.body) s.notes.push(`${it.name}: download failed (${res.status})`)
          else {
            const tw = await MultipartWriter.start(tmp, "video/mp4")
            let c = crcStart(), size = 0
            const reader = res.body.getReader()
            for (;;) {
              const { value, done } = await reader.read()
              if (done) break
              c = crcUpdate(c, value); size += value.length
              await tw.write(value)
            }
            await tw.complete()
            await addEntry(it.name, crcEnd(c), size, async put => { await pipeR2(tmp, put) })
            await deleteKey(tmp)
          }
        }
      }
      s.cursor++
      s.filesDone = s.cursor
    }

    if (s.cursor >= s.items.length) {
      const readme = Buffer.from([
        `Everything ${s.companyName} has in Vantro, downloaded on ${new Date().toUTCString()}.`,
        "",
        "spreadsheets/  one .csv file per kind of record. Opens in Excel, Numbers or Google Sheets. Times are UTC.",
        "files/         every photo, receipt, document and video, in the same folders as the",
        "               web addresses in the spreadsheets, so each row can be matched to its file.",
        "               files/audit-archive/ holds the Audit Packs as they were issued.",
        "",
        ...s.notes,
        "",
      ].join("\r\n"), "utf8")
      await addEntry("README.txt", crcEnd(crcUpdate(crcStart(), readme)), readme.length, put => put(readme))
      await write(centralDirectory(s.entries, s.offset))
      await w.complete()
      await deleteKey(pendingKey(companyId, id))
      s.state = "ready"
      s.readyAt = new Date().toISOString()
      s.writer = null
      s.lockedUntil = 0
      // Entries are only needed to write the end of the ZIP; keep status.json small.
      s.entries = []
      s.items = []
      await save(s)
      if (onReady) await onReady(s).catch(err => console.error("[export] onReady failed:", err?.message || err))
      return s
    }

    await putSmall(pendingKey(companyId, id), w.pending(), "application/octet-stream")
    s.writer = w.st
    s.lockedUntil = 0
    await save(s)
    return s
  } catch (err: any) {
    console.error(`[export] ${companyId}/${id} step failed:`, err?.message || err)
    // The place is not saved, so the next step redoes this one from the last save.
    const fresh = await loadExport(companyId, id)
    if (fresh) { fresh.lockedUntil = 0; fresh.error = String(err?.message || err).slice(0, 300); await save(fresh) }
    return fresh
  }
}

/** A link to the finished ZIP, good for one hour. */
export async function downloadUrl(companyId: string, id: string, fileName: string): Promise<string> {
  return getSignedUrl(r2(), new GetObjectCommand({
    Bucket: bucket(),
    Key: zipKey(companyId, id),
    ResponseContentDisposition: `attachment; filename="${fileName.replace(/[^A-Za-z0-9._-]/g, "-")}"`,
  }), { expiresIn: 3600 })
}

export function exportFileName(companyName: string, at: string) {
  const slug = companyName.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "").toLowerCase() || "company"
  return `vantro-${slug}-${at.slice(0, 10)}.zip`
}

