import { NextResponse } from "next/server"
import { verifyActiveFieldToken } from "@/lib/auth"
import { checkRateLimit } from "@/lib/rate-limit"
import { createServiceClient } from "@/lib/supabase/server"
import { check, meteredCompany, meteredFor, PLAN_LIMITS } from "@/lib/usage"
import { toPlan } from "@/lib/plan"

const CF_ACCOUNT_ID = process.env.CLOUDFLARE_ACCOUNT_ID
const CF_STREAM_TOKEN = process.env.CLOUDFLARE_STREAM_TOKEN
const CF_STREAM_SUBDOMAIN = "customer-6416opuz33lyk78q.cloudflarestream.com"

export async function POST(request: Request) {
  // audit-guard-2026-05-19 - security hardening pass
  {
    const _ip = (request.headers.get("x-forwarded-for") || "unknown").split(",")[0].trim()
    const _ok = await checkRateLimit(`stream-upload-url:ip:${_ip}`, 20, 3600)
    if (!_ok) {
      return NextResponse.json({ error: "Too many requests. Slow down." }, { status: 429 })
    }
  }

  const installer = await verifyActiveFieldToken(request)
  if (!installer) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })

  // Fair use (lib/usage.ts). Checked before Stream is asked for anything: a
  // refusal now costs the worker nothing, a refusal after the upload would
  // lose their clip. Stream itself then stops the recording at whichever is
  // shorter, the 3-minute clip limit or what is left of the month.
  const service = await createServiceClient()
  const company = await meteredCompany(service, installer.companyId)
  let maxDurationSeconds = 300
  let creator: string | undefined
  if (company && meteredFor(company)) {
    const allowed = await check(service, company, "video_seconds", 1)
    if (!allowed.ok) {
      return NextResponse.json({ error: allowed.message, code: allowed.code }, { status: allowed.status })
    }
    const clipMax = PLAN_LIMITS[toPlan(company.plan)].clipMaxSeconds
    maxDurationSeconds = Math.max(1, Math.min(clipMax, allowed.remaining ?? clipMax))
    // Tags the video with its company, which is how its minutes are counted.
    creator = company.id
  }

  try {
    // Request a one-time upload URL from Cloudflare Stream
    const res = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${CF_ACCOUNT_ID}/stream/direct_upload`,
      {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${CF_STREAM_TOKEN}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          maxDurationSeconds,
          ...(creator ? { creator } : {}),
          expiry: new Date(Date.now() + 10 * 60 * 1000).toISOString() // 10 min
        })
      }
    )

    const data = await res.json()
    if (!data.success) {
      console.error("Cloudflare direct_upload failed:", JSON.stringify(data))
      return NextResponse.json({ error: "Upload URL creation failed", cfError: data.errors }, { status: 500 })
    }

    const uid = data.result.uid
    const uploadURL = data.result.uploadURL

    return NextResponse.json({
      uploadURL,
      uid,
      maxDurationSeconds,
      playbackUrl: `https://${CF_STREAM_SUBDOMAIN}/${uid}/manifest/video.m3u8`,
      embedUrl: `https://${CF_STREAM_SUBDOMAIN}/${uid}/iframe`,
      thumbnailUrl: `https://${CF_STREAM_SUBDOMAIN}/${uid}/thumbnails/thumbnail.jpg`
    })
  } catch (e: any) {
    return NextResponse.json({ error: e.message }, { status: 500 })
  }
}
