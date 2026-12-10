// lib/stream-videos.ts
// Cloudflare Stream videos a company owns, found from our own rows (not from
// Stream's list, which only knows the company for videos tagged since Dec
// 2026), and the Stream API calls the archive needs.

export const STREAM_HOST = "customer-6416opuz33lyk78q.cloudflarestream.com"

const UID_IN_URL = /(?:cloudflarestream\.com|videodelivery\.net)\/([a-f0-9]{32})/i

/** The Stream uid in a stored video link, or null if it is not a Stream link. */
export function streamUidFromUrl(url: string | null | undefined): string | null {
  if (!url) return null
  const m = String(url).match(UID_IN_URL)
  return m ? m[1].toLowerCase() : null
}

export function isStreamUid(uid: string | null | undefined): uid is string {
  return !!uid && /^[a-f0-9]{32}$/i.test(uid)
}

/** Where a page should point to play a video: through /api/video, which knows whether it has moved. */
export function playableVideoUrl(urlOrUid: string | null | undefined, base = ""): string | null {
  if (!urlOrUid) return null
  const uid = isStreamUid(urlOrUid) ? urlOrUid.toLowerCase() : streamUidFromUrl(urlOrUid)
  return uid ? `${base}/api/video/${uid}` : urlOrUid
}

export type CompanyVideo = { uid: string; entityId: string; source: string }

/** Every Stream video referenced by one company's records, with the record it belongs to. */
export async function companyStreamVideos(service: any, companyId: string): Promise<CompanyVideo[]> {
  const out = new Map<string, CompanyVideo>()
  const put = (uid: string | null, entityId: string, source: string) => {
    if (uid && !out.has(uid)) out.set(uid, { uid, entityId, source })
  }
  const { data: walks } = await service
    .from("walkthroughs")
    .select("id, clips:walkthrough_clips(stream_video_id)")
    .eq("company_id", companyId)
  for (const w of walks || []) for (const c of w.clips || []) put(isStreamUid(c?.stream_video_id) ? c.stream_video_id.toLowerCase() : null, w.id, "walkthrough")
  for (const [table, source] of [["diary_entries", "diary"], ["qa_submissions", "qa"], ["checklist_run_items", "checklist"]] as const) {
    const { data, error } = await service.from(table).select("id, video_url").eq("company_id", companyId).not("video_url", "is", null)
    if (error) continue
    for (const r of data || []) put(streamUidFromUrl(r.video_url), r.id, source)
  }
  return [...out.values()]
}

/** The text of every issued Audit Pack manifest for a company, for "is this record in a pack?". */
export async function issuedPackText(service: any, companyId: string): Promise<string> {
  const { data } = await service.from("audit_packs").select("manifest").eq("company_id", companyId).not("manifest", "is", null)
  return (data || []).map((p: any) => JSON.stringify(p.manifest)).join("\n")
}

// ---------------------------------------------------------------- Stream API

function api(path: string, init: RequestInit = {}) {
  return fetch(`https://api.cloudflare.com/client/v4/accounts/${process.env.CLOUDFLARE_ACCOUNT_ID}/stream${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${process.env.CLOUDFLARE_STREAM_TOKEN}`, "Content-Type": "application/json", ...(init.headers || {}) },
    cache: "no-store",
  })
}

export type StreamDetails = { uid: string; created: string; duration: number; ready: boolean } | null | "gone"

export async function streamDetails(uid: string): Promise<StreamDetails> {
  const res = await api(`/${uid}`)
  if (res.status === 404) return "gone"
  const data = await res.json().catch(() => null)
  if (!data?.success) return null
  const v = data.result
  return { uid, created: v.created, duration: Number(v.duration), ready: !!v.readyToStream }
}

/** The MP4 download for a video: asks Stream to make one if there is none yet. */
export async function streamDownload(uid: string): Promise<{ status: "ready"; url: string } | { status: "preparing" } | { status: "failed"; why: string }> {
  const res = await api(`/${uid}/downloads`)
  const data = await res.json().catch(() => null)
  const d = data?.result?.default
  if (d?.status === "ready" && d.url) return { status: "ready", url: d.url }
  if (d?.status === "inprogress") return { status: "preparing" }
  if (d?.status === "error") return { status: "failed", why: "Stream could not make the MP4" }
  const make = await api(`/${uid}/downloads`, { method: "POST" })
  const made = await make.json().catch(() => null)
  if (!made?.success) return { status: "failed", why: JSON.stringify(made?.errors || made).slice(0, 200) }
  return made.result?.default?.status === "ready" && made.result.default.url
    ? { status: "ready", url: made.result.default.url }
    : { status: "preparing" }
}

export async function deleteFromStream(uid: string): Promise<boolean> {
  const res = await api(`/${uid}`, { method: "DELETE" })
  return res.ok || res.status === 404
}

/**
 * May anything delete a Stream copy? Not until the owner has seen the archive
 * proof pass on Northbridge (decided 10 Dec 2026): until then the archive only
 * copies, and day-30 deletion leaves Stream alone. Set
 * VIDEO_ARCHIVE_DELETE_FROM_STREAM=1 on Vercel to allow it.
 */
export function streamDeletionAllowed(): boolean {
  return process.env.VIDEO_ARCHIVE_DELETE_FROM_STREAM === "1"
}
