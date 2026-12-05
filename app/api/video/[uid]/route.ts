// GET /api/video/<uid>
// Plays a video wherever it now lives: on Cloudflare Stream while the Stream
// copy exists, from our own storage once the archive has moved it
// (app/api/cron/video-archive). Every player in the dashboard points here, so
// moving a video never breaks a page. ?watch=1 for a full-page link.
//
// Public, as the Stream links it replaces were: the 32-character uid is the
// capability.

import { NextResponse } from "next/server"
import { createServiceClient } from "@/lib/supabase/server"
import { STREAM_HOST, isStreamUid } from "@/lib/stream-videos"

export const dynamic = "force-dynamic"

export async function GET(request: Request, { params }: { params: Promise<{ uid: string }> }) {
  const { uid: raw } = await params
  if (!isStreamUid(raw)) return NextResponse.json({ error: "Not found" }, { status: 404 })
  const uid = raw.toLowerCase()
  const watch = new URL(request.url).searchParams.get("watch") === "1"
  const service = await createServiceClient()
  const { data } = await service.from("video_archives").select("r2_key, stream_deleted_at").eq("stream_uid", uid).maybeSingle()
  const base = (process.env.CLOUDFLARE_R2_PUBLIC_URL || "").replace(/\/$/, "")
  const target = data?.stream_deleted_at && base
    ? `${base}/${data.r2_key}`
    : `https://${STREAM_HOST}/${uid}/${watch ? "watch" : "iframe"}`
  return NextResponse.redirect(target, { status: 302, headers: { "Cache-Control": "private, max-age=300" } })
}
