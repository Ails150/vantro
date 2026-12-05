// app/api/cron/video-archive/route.ts
//
// Daily. Moves a company's videos off Cloudflare Stream once they are 30 days
// old (fair use, lib/usage.ts): Stream charges for every minute it stores, our
// own storage (R2) costs a fraction of that. Paid-only pilot companies only.
//
// For each video, in this order, and only moving on when the step before is
// confirmed:
//   1. Ask Stream for an MP4 copy. Stream takes a while to make one; a video
//      whose copy is not ready yet is simply picked up by tomorrow's run.
//   2. Stream the MP4 into R2 at video-archive/<company>/<uid>.mp4, computing
//      its SHA-256 on the way, and record that as evidence (evidence_hashes).
//   3. Write video_archives. From here a good copy is on record.
//   4. Delete the Stream copy -- UNLESS the video's record is in an Audit Pack
//      already issued. An issued pack links straight to Stream, and must keep
//      working for the client who holds it (owner's decision, 5 Dec 2026).
// Players go through /api/video/<uid>, which serves whichever copy exists.
//
// ?dryRun=1 reports what would happen and changes nothing.
//
// Two settings exist only for a local proof run, and are never set on Vercel:
//   VIDEO_ARCHIVE_AGE_DAYS   a shorter age than 30 days
//   VIDEO_ARCHIVE_COPY_ONLY  "1": copy and record, but leave Stream alone, so
//                            the copy can be watched before anything is deleted

import { NextResponse } from "next/server"
import { createServiceClient } from "@/lib/supabase/server"
import { authoriseCron } from "@/lib/cron-auth"
import { meteredFor } from "@/lib/usage"
import { recordFileHash } from "@/lib/evidence"
import { streamToR2 } from "@/lib/r2-stream"
import { companyStreamVideos, deleteFromStream, issuedPackText, streamDetails, streamDownload } from "@/lib/stream-videos"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"
export const maxDuration = 300

const AGE_DAYS = (() => {
  const n = Number(process.env.VIDEO_ARCHIVE_AGE_DAYS)
  return Number.isFinite(n) && n >= 0 && process.env.VERCEL !== "1" ? n : 30
})()
const COPY_ONLY = process.env.VIDEO_ARCHIVE_COPY_ONLY === "1"
const BUDGET_MS = 240_000

export async function GET(request: Request) {
  if (!authoriseCron(request).ok) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
  const dryRun = new URL(request.url).searchParams.get("dryRun") === "1"
  const started = Date.now()
  const service = await createServiceClient()
  const cutoff = Date.now() - AGE_DAYS * 86_400_000

  const { data: companies } = await service.from("companies").select("id, slug, name, plan")
  const report: any[] = []
  for (const c of (companies || []).filter(meteredFor)) {
    const videos = await companyStreamVideos(service, c.id)
    if (videos.length === 0) continue
    const { data: done } = await service
      .from("video_archives")
      .select("stream_uid, kept_on_stream, stream_deleted_at")
      .eq("company_id", c.id)
    const known = new Map((done || []).map((r: any) => [r.stream_uid, r]))
    const packs = await issuedPackText(service, c.id)
    const line = { company: c.name, videos: videos.length, archived: 0, deletedFromStream: 0, keptForPack: 0, preparing: 0, young: 0, gone: 0, failed: [] as string[] }

    for (const v of videos) {
      if (Date.now() - started > BUDGET_MS) break
      const prior: any = known.get(v.uid)
      if (prior && (prior.stream_deleted_at || prior.kept_on_stream)) continue
      const inPack = packs.includes(v.entityId)
      try {
        if (!prior) {
          const d = await streamDetails(v.uid)
          if (d === "gone") { line.gone++; continue }
          if (!d) { line.failed.push(`${v.uid}: Stream did not answer`); continue }
          if (new Date(d.created).getTime() > cutoff) { line.young++; continue }
          if (dryRun) { line.archived++; if (inPack) line.keptForPack++; else line.deletedFromStream++; continue }
          const dl = await streamDownload(v.uid)
          if (dl.status === "preparing") { line.preparing++; continue }
          if (dl.status === "failed") { line.failed.push(`${v.uid}: ${dl.why}`); continue }
          const res = await fetch(dl.url)
          if (!res.ok || !res.body) { line.failed.push(`${v.uid}: download ${res.status}`); continue }
          const key = `video-archive/${c.id}/${v.uid}.mp4`
          const copy = await streamToR2(key, res.body, "video/mp4")
          await recordFileHash({ companyId: c.id, storagePath: key, sha256: copy.sha256 })
          const { error } = await service.from("video_archives").insert({
            stream_uid: v.uid, company_id: c.id, r2_key: key, bytes: copy.bytes, sha256: copy.sha256,
            duration_seconds: d.duration > 0 ? d.duration : null, stream_created_at: d.created, kept_on_stream: inPack,
          })
          if (error) { line.failed.push(`${v.uid}: record ${error.message}`); continue }
          line.archived++
        }
        if (inPack) {
          if (prior && !prior.kept_on_stream && !dryRun) await service.from("video_archives").update({ kept_on_stream: true }).eq("stream_uid", v.uid)
          line.keptForPack++
          continue
        }
        if (dryRun || COPY_ONLY) continue
        if (await deleteFromStream(v.uid)) {
          await service.from("video_archives").update({ stream_deleted_at: new Date().toISOString() }).eq("stream_uid", v.uid)
          line.deletedFromStream++
        } else line.failed.push(`${v.uid}: Stream delete refused; kept, will retry`)
      } catch (err: any) {
        line.failed.push(`${v.uid}: ${err?.message || err}`)
      }
    }
    console.log(`[video-archive]${dryRun ? " DRY RUN" : ""} ${JSON.stringify(line)}`)
    report.push(line)
  }
  return NextResponse.json({ ok: true, dryRun, report })
}
