import { NextResponse } from "next/server"
import { can, toPlan } from "@/lib/plan"
import { schemeFeatureEnabled } from "@/lib/schemes/driver"
import Anthropic from "@anthropic-ai/sdk"
import { createClient, createServiceClient } from "@/lib/supabase/server"
import { isDashboardRole } from "@/lib/company-context"

import { fetchAuditData } from "@/lib/audit/data"
import { isDrawnSignature } from "@/lib/variation-document"
import { streamUidFromUrl } from "@/lib/stream-videos"
import { check as usageCheck, meteredFor, record as recordUsage } from "@/lib/usage"
import { attendanceCells } from "@/lib/audit/attendance"
import { createPackRecord, type PackIntegrity } from "@/lib/audit/pack"

import { formatDateTime, formatIn, formatTime } from "@/lib/format-time"
type AnyRow = Record<string, any>

// ---------------- Helpers ----------------
function escapeHtml(s: any): string {
  if (s == null) return ""
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
}

/**
 * Render an inline HTML5 video player + "Open full size" link.
 * Used in diary cards and QA cards as evidence playback.
 * Returns empty string if no URL provided.
 */
function renderVideoBlock(videoUrl: string | null | undefined, label: string = "Video evidence"): string {
  if (!videoUrl) return ""
  // A Stream video may since have moved to our own storage (video-archive),
  // so the pack links through /api/video, which serves whichever copy exists.
  const uid = streamUidFromUrl(videoUrl)
  if (uid) {
    const app = (process.env.NEXT_PUBLIC_APP_URL || "https://app.getvantro.com").replace(/\/$/, "")
    videoUrl = `${app}/api/video/${uid}`
  }
  const safe = escapeHtml(videoUrl)

  // Cloudflare Stream URLs end in /iframe and are HTML pages, not video files.
  // They must be rendered with <iframe>, not <video>.
  // Examples:
  //   https://customer-XXX.cloudflarestream.com/UID/iframe
  //   https://iframe.videodelivery.net/UID
  //   https://watch.cloudflarestream.com/UID
  const isCloudflareStream =
    videoUrl.includes("cloudflarestream.com") ||
    videoUrl.includes("videodelivery.net") ||
    videoUrl.endsWith("/iframe") ||
    !!uid

  // Build "Open full size" link — for Stream URLs, derive the watch page
  let openUrl = videoUrl
  if (uid) {
    openUrl = `${videoUrl}?watch=1`
  } else if (isCloudflareStream && videoUrl.endsWith("/iframe")) {
    // Replace /iframe suffix with /watch for a public view page
    openUrl = videoUrl.replace(/\/iframe$/, "/watch")
  }
  const safeOpenUrl = escapeHtml(openUrl)

  if (isCloudflareStream) {
    return `
    <div class="video-block">
      <div class="video-frame-wrap">
        <iframe class="video-frame" src="${safe}" allow="accelerometer; gyroscope; autoplay; encrypted-media; picture-in-picture;" allowfullscreen></iframe>
      </div>
      <div class="video-caption">
        <span class="video-label">${escapeHtml(label)}</span>
        <a href="${safeOpenUrl}" target="_blank" rel="noopener" class="video-link">Open in new tab &rarr;</a>
      </div>
    </div>`
  }

  // Direct video file (R2, Supabase, etc) — use <video> tag
  return `
    <div class="video-block">
      <video class="video-player" controls preload="metadata" playsinline>
        <source src="${safe}">
        Your browser does not support inline video playback. <a href="${safe}" target="_blank">Download video</a>
      </video>
      <div class="video-caption">
        <span class="video-label">${escapeHtml(label)}</span>
        <a href="${safe}" target="_blank" rel="noopener" class="video-link">Open full size &rarr;</a>
      </div>
    </div>`
}

/**
 * Aggressively hide test/dev diary entries from the audit report.
 * Returns true if entry should be SHOWN, false to hide.
 *
 * Always KEEP if:
 *  - ai_alert_type is "blocker" or "issue" (signal entries)
 *  - has a non-empty reply (someone engaged)
 *
 * Otherwise HIDE if:
 *  - empty text + no photos + no video
 *  - text under 10 chars + no photos + no video
 *  - text matches known test patterns (test, tt, q1-q9, random, etc.)
 */
function isRealDiaryEntry(d: any): boolean {
  // Always keep alert-tagged or replied entries — they have real value
  if (d.ai_alert_type === "blocker" || d.ai_alert_type === "issue") return true
  if (d.reply && String(d.reply).trim().length > 0) return true

  const text = (d.entry_text || "").trim()
  const hasPhotos = Array.isArray(d.photo_urls) && d.photo_urls.length > 0
  const hasVideo = !!d.video_url

  // No content at all -> hide
  if (!text && !hasPhotos && !hasVideo) return false

  // Test pattern matchers (case-insensitive, exact match after trim)
  const testPatterns = [
    /^test\d*$/i,
    /^tt+$/i,
    /^q\d+$/i,
    /^btay$/i,
    /^random$/i,
    /^laptop$/i,
    /^bigg+$/i,
    /^tasd+$/i,
    /^photo entry$/i,
    /^video entry$/i,
    /^test\s+\w{1,5}$/i,        // "test new", "test cars policy" etc.
    /^test\s*\d+$/i,
    /^\d+$/i,                     // pure numbers
    /^[a-z]{1,3}$/i,               // 1-3 letter junk like "gh", "io"
  ]
  if (testPatterns.some((p) => p.test(text))) return false

  // Short text + no media -> almost certainly test
  if (text.length < 10 && !hasPhotos && !hasVideo) return false

  return true
}

/**
 * Group diary entries by calendar day (UK timezone).
 * Returns array of { date, label, entries[] } sorted oldest first.
 */
function groupDiaryByDay(entries: any[]): Array<{ date: string; label: string; entries: any[] }> {
  const groups: Record<string, { date: string; label: string; entries: any[] }> = {}
  for (const d of entries) {
    if (!d.created_at) continue
    const dt = new Date(d.created_at)
    const dateKey = dt.toISOString().slice(0, 10) // YYYY-MM-DD
    const label = formatIn(dt, {
      weekday: "long", day: "2-digit", month: "long", year: "numeric"
    })
    if (!groups[dateKey]) groups[dateKey] = { date: dateKey, label, entries: [] }
    groups[dateKey].entries.push(d)
  }
  return Object.values(groups).sort((a, b) => a.date.localeCompare(b.date))
}

function fmtDateTime(s: string | null | undefined): string {
  if (!s) return "—"
  try {
    return formatIn(s, {
      day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit",
    })
  } catch { return String(s) }
}

function fmtDate(s: string | null | undefined): string {
  if (!s) return "—"
  try {
    return formatIn(s, { day: "2-digit", month: "short", year: "numeric" })
  } catch { return String(s) }
}

// ---------------- Templated narrative ----------------

function buildTemplatedNarrative(data: any): string {
  const { signins, qa, diary, defects, variations, period } = data
  const installerSet = new Set<string>()
  let totalHours = 0, autoClosed = 0, departedEarly = 0
  for (const s of signins) {
    if (s.users?.name) installerSet.add(s.users.name)
    if (s.hours_worked) totalHours += Number(s.hours_worked) || 0
    if (s.auto_closed) autoClosed++
    if (s.departed_early) departedEarly++
  }
  const installers = Array.from(installerSet)
  const blockers = diary.filter((d: any) => d.ai_alert_type === "blocker").length
  const issues = diary.filter((d: any) => d.ai_alert_type === "issue").length
  const photoCount = diary.reduce((n: number, d: any) => n + (d.photo_urls?.length || 0), 0)
    + qa.filter((q: any) => q.photo_url).length
    + defects.filter((d: any) => d.photo_url).length
  // A pass/fail checklist item is submitted with state 'pass' or 'fail'; an
  // item that goes through office approval ends 'approved' or 'rejected'.
  // Counting only the approval words scored every passed item as a failure --
  // a job whose only check passed printed "QA compliance 0%" in red.
  const qaPass = qa.filter((q: any) => q.state === "approved" || q.state === "pass" || q.value === "pass").length
  const qaFail = qa.filter((q: any) => q.state === "rejected" || q.state === "fail" || q.value === "fail").length
  const qaPending = qa.length - qaPass - qaFail
  const openDefects = defects.filter((d: any) => d.status === "open").length
  const resolvedDefects = defects.filter((d: any) => d.status === "resolved").length
  const critical = defects.filter((d: any) => d.severity === "critical").length

  const periodStr = period.from || period.to
    ? `between ${fmtDate(period.from)} and ${fmtDate(period.to)}`
    : "across the full job period"

  const p1 = installers.length === 0
    ? `No site activity has been recorded ${periodStr}.`
    : `${periodStr.charAt(0).toUpperCase() + periodStr.slice(1)}, ${installers.length === 1 ? installers[0] : `${installers.length} installers (${installers.join(", ")})`} logged ${signins.length} sign-in${signins.length === 1 ? "" : "s"} on this job, totalling ${totalHours.toFixed(1)} hours on site.`

  const flags: string[] = []
  if (autoClosed > 0) flags.push(`${autoClosed} sign-in${autoClosed === 1 ? " was" : "s were"} auto-closed without a proper sign-out`)
  if (departedEarly > 0) flags.push(`${departedEarly} departed early`)
  const p2 = flags.length > 0
    ? `Attendance flags: ${flags.join("; ")}. These should be reviewed against the schedule.`
    : `All sign-ins completed cleanly with proper sign-out.`

  const qaParts: string[] = []
  if (qa.length === 0) qaParts.push("No quality checks were submitted in this period")
  else {
    const bits: string[] = []
    if (qaPass > 0) bits.push(`${qaPass} passed`)
    if (qaFail > 0) bits.push(`${qaFail} failed`)
    if (qaPending > 0) bits.push(`${qaPending} pending`)
    qaParts.push(`${qa.length} quality check${qa.length === 1 ? "" : "s"} submitted (${bits.join(", ")})`)
  }
  if (diary.length > 0) {
    qaParts.push(`${diary.length} diary entr${diary.length === 1 ? "y" : "ies"} logged`)
    if (blockers > 0 || issues > 0) {
      const ai: string[] = []
      if (blockers > 0) ai.push(`${blockers} blocker${blockers === 1 ? "" : "s"}`)
      if (issues > 0) ai.push(`${issues} issue${issues === 1 ? "" : "s"}`)
      qaParts.push(`AI flagged ${ai.join(" and ")}`)
    }
  }
  if (photoCount > 0) qaParts.push(`${photoCount} photo${photoCount === 1 ? "" : "s"} captured as evidence`)
  const p3 = qaParts.join("; ") + "."

  const defectParts: string[] = []
  if (defects.length === 0) defectParts.push("No defects raised in this period.")
  else {
    if (openDefects > 0) defectParts.push(`${openDefects} defect${openDefects === 1 ? " remains" : "s remain"} open`)
    if (resolvedDefects > 0) defectParts.push(`${resolvedDefects} resolved`)
    if (critical > 0) defectParts.push(`${critical} flagged as critical`)
  }
  const p4 = defectParts.length > 0 ? defectParts.join(", ") + "." : ""

  return [p1, p2, p3, p4].filter(Boolean).join("\n\n")
}

async function buildAINarrative(data: any): Promise<string | null> {
  const apiKey = process.env.ANTHROPIC_API_KEY
  if (!apiKey) return null
  try {
    const client = new Anthropic({ apiKey })
    const summary = {
      job: data.job?.name,
      period: data.period,
      signins_count: data.signins.length,
      total_hours: data.signins.reduce((n: number, s: any) => n + (Number(s.hours_worked) || 0), 0).toFixed(1),
      installers: Array.from(new Set(data.signins.map((s: any) => s.users?.name).filter(Boolean))),
      auto_closed: data.signins.filter((s: any) => s.auto_closed).length,
      departed_early: data.signins.filter((s: any) => s.departed_early).length,
      flag_reasons: data.signins.map((s: any) => s.flag_reason).filter(Boolean),
      qa_count: data.qa.length,
      qa_states: data.qa.map((q: any) => q.state),
      diary_count: data.diary.length,
      blockers: data.diary.filter((d: any) => d.ai_alert_type === "blocker").length,
      issues: data.diary.filter((d: any) => d.ai_alert_type === "issue").length,
      diary_summaries: data.diary.slice(0, 10).map((d: any) => d.entry_text).filter(Boolean).slice(0, 5),
      variations_count: (data.variations || []).length,
      variation_summaries: (data.variations || []).slice(0, 10).map((v: any) => v.description).filter(Boolean),
      defects_open: data.defects.filter((d: any) => d.status === "open").length,
      defects_resolved: data.defects.filter((d: any) => d.status === "resolved").length,
      defects_critical: data.defects.filter((d: any) => d.severity === "critical").length,
      defects_descriptions: data.defects.map((d: any) => d.description).filter(Boolean),
    }
    const msg = await client.messages.create({
      model: "claude-haiku-4-5-20251001",
      max_tokens: 600,
      messages: [{
        role: "user",
        content: `You are writing an executive summary for a UK construction site audit report. Use British English. Be factual, neutral, professional. 3 short paragraphs. No headers, no bullet points, no markdown — flowing prose only. Lead with what happened, follow with attendance and compliance picture, close with outstanding issues. Do not invent details not in the data. Do not editorialise.

Audit data:
${JSON.stringify(summary, null, 2)}

Write the executive summary now.`
      }],
    })
    const block = msg.content.find((b: any) => b.type === "text") as any
    return block?.text || null
  } catch (e: any) {
    console.error("[audit/report] AI narrative error:", e?.message)
    return null
  }
}



// ---------------- HTML render ----------------

function renderReport(data: any, narrative: string, narrativeIsAI: boolean, integrity: PackIntegrity | null): string {
  const { job, company, period, signins, qa, diary, defects, variations = [], toolboxTalks = [], rams = { current: null, versions: [], signatures: [], outstanding: [], crewSize: 0 }, incidents = [], schemeRegistration = null } = data
  // Phase 1.2: the reference printed on this report is the one it is registered
  // under, so a reader who quotes it at /verify gets an answer. It used to be
  // built here from the job name and a slice of Date.now() -- never stored,
  // never unique, and resolvable by nothing.
  const refId = integrity?.reference
    || `VTR-UNREGISTERED-${job.name.replace(/\s+/g, "").toUpperCase().slice(0, 8)}-${Date.now().toString().slice(-8)}`

  // Phase 1.4: the human chain of custody. Everything else in this report says
  // what happened on site; this says what happened to that evidence afterwards
  // -- who approved, resolved, edited or tried to delete, and when. An assessor
  // questions that half at least as often as the capture itself.
  const adminLog: AnyRow[] = data.adminLog || []
  const adminLogRows = adminLog.map((r: AnyRow) => `
    <tr>
      <td>${escapeHtml(fmtDateTime(r.created_at))}</td>
      <td>${escapeHtml((r.users as any)?.name || "—")}</td>
      <td>${escapeHtml(String(r.action || "").replace(/_/g, " "))}</td>
      <td>${escapeHtml(r.entity_type || "—")}</td>
    </tr>`).join("")

  const adminLogSection = `
<!-- APPENDIX: Administrative actions -->
<section class="page">
  <h2>Appendix &mdash; Administrative actions</h2>
  <p class="muted">
    Every recorded action taken on this job's evidence during the period, in order.
    Read-only activity is excluded. This is the human half of the chain of custody:
    the records above show what was captured, this shows what was done with it.
  </p>
  ${adminLog.length === 0
    ? `<p class="muted"><em>No administrative actions were recorded against this job in this period. That means none were logged, not that none occurred &mdash; logging covers the actions the application records, and is not a complete account of database access.</em></p>`
    : `<table class="tbl">
        <thead><tr><th>When</th><th>Who</th><th>Action</th><th>Record type</th></tr></thead>
        <tbody>${adminLogRows}</tbody>
      </table>`}
  <div class="footer">
    <span>Vantro &middot; getvantro.com &middot; Ref ${refId}</span>
    <span>End of appendix</span>
  </div>
</section>
`

  // Page 1 integrity block. Every line is either printed from the manifest or
  // is a statement the manifest backs up. Nothing is asserted in prose that is
  // not computed -- that was the failure of the old chain-of-custody section.
  const cov = integrity?.coverage
  const captured = cov ? cov.created + cov.signedOut : 0
  // The strip at the very top of page one. Evidence integrity is the whole
  // argument this document makes, and it used to be buried on page two under
  // the attendance table. A reader who takes one thing from the first screen
  // should take this.
  const verifyBanner = !integrity || integrity.error
    ? `<div class="verify-strip verify-strip-warn">
      <strong>This copy is not registered.</strong>
      <span>${escapeHtml(integrity?.error || "No integrity record was produced for this report.")} The reference below cannot be verified.</span>
    </div>`
    : `<div class="verify-strip">
      <strong>This document is independently verifiable at getvantro.com/verify</strong>
      <span>Pack reference <code>${escapeHtml(refId)}</code> &middot; ${integrity.evidenceCount} record${integrity.evidenceCount === 1 ? "" : "s"} hashed at capture${integrity.signed ? " &middot; Ed25519 signed" : ""}</span>
    </div>`

  const integrityBlock = !integrity || integrity.error
    ? `<h3>Evidence integrity</h3>
  <p class="muted" style="border:1px solid #c48a00;background:#fff8e6;padding:10px;border-radius:6px">
    <strong>This copy is not registered.</strong>
    ${escapeHtml(integrity?.error || "No integrity record was produced for this report.")}
    The reference above cannot be verified.
  </p>`
    : `<h3>Evidence integrity</h3>
  <p class="muted">
    Every record behind this report was hashed (SHA-256) by the database inside the transaction
    that wrote it. Records cannot be silently altered: identity fields are immutable, sign-out
    position and expense receipts are write-once, and any other change appends a new hash linked
    to the one it replaces. Photos and videos are hashed from their bytes at upload, not from
    their address.
  </p>
  <dl class="meta">
    <dt>Pack reference</dt><dd>${escapeHtml(refId)}</dd>
    <dt>Merkle root</dt><dd>${escapeHtml((integrity.merkleRoot || "").slice(0, 16))}… <span class="muted">(${integrity.evidenceCount} record${integrity.evidenceCount === 1 ? "" : "s"}; full root in the appendix below)</span></dd>
    <dt>Signature</dt><dd>${integrity.signed ? "Ed25519, server-side" : "<strong>Unsigned</strong> — no signing key configured"}</dd>
    <dt>Verify at</dt><dd>getvantro.com/verify</dd>
  </dl>
  ${cov ? `<p class="muted">
    ${captured} record${captured === 1 ? "" : "s"} hashed at the moment of capture${
      cov.backfill > 0
        ? `, ${cov.backfill} hashed later when integrity hashing was introduced — for those this proves no change since then, <strong>not</strong> since capture`
        : ""
    }${
      cov.amended > 0
        ? `, ${cov.amended} amended after capture and recorded as such`
        : ""
    }.
  </p>` : ""}
  <p class="muted" style="font-family:ui-monospace,monospace;font-size:9px;word-break:break-all">
    Root ${escapeHtml(integrity.merkleRoot || "")}${integrity.signature ? `<br/>Signature ${escapeHtml(integrity.signature)}` : ""}
  </p>`
  const generated = new Date()
  const installerSet = new Set<string>()
  let totalHours = 0
  for (const s of signins) {
    if (s.users?.name) installerSet.add(s.users.name)
    totalHours += Number(s.hours_worked) || 0
  }
  const photoCount = diary.filter(isRealDiaryEntry).reduce((n: number, d: any) => n + (d.photo_urls?.length || 0), 0)
    + qa.filter((q: any) => q.photo_url).length + defects.filter((d: any) => d.photo_url).length
  const qaPass = qa.filter((q: any) => q.state === "approved" || q.state === "pass" || q.value === "pass").length
  const qaFail = qa.filter((q: any) => q.state === "rejected" || q.state === "fail" || q.value === "fail").length
  const compliance = qa.length > 0 ? Math.round((qaPass / qa.length) * 100) : 0
  const openDefects = defects.filter((d: any) => d.status === "open").length
  const blockers = diary.filter((d: any) => d.ai_alert_type === "blocker").length
  const aiFlags = diary.filter((d: any) => d.ai_alert_type).length

  const periodStr = period.from || period.to
    ? `${period.from ? fmtDate(period.from) : "Start"} → ${period.to ? fmtDate(period.to) : "Now"}`
    : "All time"

  // Sections
  const attendanceRows = signins.map((s: any) => {
    // A shift that is still running, or one too short to round to 0.1h, said
    // "—" in both columns -- a gap where a figure belongs, in the document
    // somebody reads before paying for the work. See lib/audit/attendance.ts.
    const cells = attendanceCells(s, fmtDateTime)
    const flags: string[] = []
    if (s.auto_closed) flags.push(`<span class="chip chip-warn">Auto-closed</span>`)
    if (s.departed_early) flags.push(`<span class="chip chip-warn">Early ${s.early_departure_minutes ? `(${s.early_departure_minutes}m)` : ""}</span>`)
    if (s.flagged) flags.push(`<span class="chip chip-flag">Flagged</span>`)
    if (s.within_range === false) flags.push(`<span class="chip chip-bad">Out of range in</span>`)
    if (s.sign_out_within_range === false) flags.push(`<span class="chip chip-bad">Out of range out</span>`)
    return `
      <tr>
        <td>${escapeHtml(s.users?.name || "Unknown")}</td>
        <td>${fmtDateTime(s.signed_in_at)}<br><span class="muted">${s.distance_from_site_metres != null ? "GPS " + s.distance_from_site_metres + "m" : "GPS not recorded"}</span></td>
        <td>${cells.inProgress ? `<span class="chip chip-warn">${cells.signedOut}</span>` : escapeHtml(cells.signedOut)}<br><span class="muted">${s.sign_out_distance_metres != null ? "GPS " + s.sign_out_distance_metres + "m" : s.signed_out_at ? "GPS not recorded" : ""}</span></td>
        <td class="num">${escapeHtml(cells.hours)}</td>
        <td>${flags.join(" ") || "—"}</td>
        <td>${s.flag_reason ? `<span class="muted">${escapeHtml(s.flag_reason)}</span>` : ""}</td>
      </tr>`
  }).join("")

  const qaCards = qa.map((q: any) => {
    const stateClass = q.state === "approved" || q.state === "pass" ? "ok" : q.state === "rejected" || q.state === "fail" ? "bad" : "neutral"
    const itemLabel = q.checklist_items?.label || q.template_id || "Quality check"
    return `
      <div class="card">
        <div class="card-head">
          <div>
            <div class="card-title">${escapeHtml(itemLabel)}</div>
            <div class="muted">${escapeHtml(q.users?.name || "Unknown")} · ${fmtDateTime(q.created_at || q.submitted_at)}</div>
          </div>
          <span class="chip chip-${stateClass}">${escapeHtml(q.state || q.value || "submitted")}</span>
        </div>
        ${q.notes ? `<div class="card-body">${escapeHtml(q.notes)}</div>` : ""}
        ${q.rejection_note ? `<div class="card-body bad-note">Rejection: ${escapeHtml(q.rejection_note)}</div>` : ""}
        ${q.photo_url ? `<img class="evidence" src="${escapeHtml(q.photo_url)}" alt="QA photo">` : ""}
        ${renderVideoBlock(q.video_url, "QA video")}
        ${q.video_ai_summary ? `<div class="ai-box"><div class="ai-label">AI video summary</div>${escapeHtml(q.video_ai_summary)}</div>` : ""}
      </div>`
  }).join("") || `<p class="empty">No quality checks recorded in this period.</p>`

  const diaryFiltered = diary.filter(isRealDiaryEntry)
  const diaryGroups = groupDiaryByDay(diaryFiltered)
  const renderDiaryCard = (d: any) => {
    const alertChip = d.ai_alert_type === "blocker" ? `<span class="chip chip-bad">Blocker</span>`
      : d.ai_alert_type === "issue" ? `<span class="chip chip-warn">Issue</span>` : ""
    const photos = (d.photo_urls || []).map((p: string) => `<img class="thumb" src="${escapeHtml(p)}" alt="">`).join("")
    const time = d.created_at
      ? formatTime(d.created_at)
      : ""
    return `
      <div class="card ${d.ai_alert_type === "blocker" ? "card-bad" : d.ai_alert_type === "issue" ? "card-warn" : ""}">
        <div class="card-head">
          <div>
            <div class="card-meta"><strong>${escapeHtml(d.users?.name || "Unknown")}</strong> · ${escapeHtml(time)}</div>
          </div>
          ${alertChip}
        </div>
        ${d.entry_text ? `<div class="card-body">${escapeHtml(d.entry_text)}</div>` : ""}
        ${d.ai_summary ? `<div class="ai-box"><div class="ai-label">AI summary</div>${escapeHtml(d.ai_summary)}</div>` : ""}
        ${renderVideoBlock(d.video_url, "Site video")}
        ${d.video_ai_summary ? `<div class="ai-box"><div class="ai-label">AI video summary</div>${escapeHtml(d.video_ai_summary)}</div>` : ""}
        ${photos ? `<div class="thumbs">${photos}</div>` : ""}
        ${d.reply ? `<div class="reply"><strong>Reply:</strong> ${escapeHtml(d.reply)}</div>` : ""}
      </div>`
  }
  const diaryCards = diaryGroups.length === 0
    ? `<p class="empty">No diary entries in this period.</p>`
    : diaryGroups.map((g) => `
        <div class="day-group">
          <div class="day-header">
            <span class="day-label">${escapeHtml(g.label)}</span>
            <span class="day-count">${g.entries.length} entr${g.entries.length === 1 ? "y" : "ies"}</span>
          </div>
          ${g.entries.map(renderDiaryCard).join("")}
        </div>`).join("")
  const diaryShownCount = diaryFiltered.length

  // ----- Variations register (Vantro USP for dispute defence) -----
  const fmtMoney = (n: any) => {
    if (n == null || n === '') return '—'
    const num = Number(n)
    if (isNaN(num)) return '—'
    return '£' + num.toLocaleString('en-GB', { minimumFractionDigits: 0, maximumFractionDigits: 2 })
  }
  // The vocabulary the workflow actually uses. Before this, 'sent', 'signed'
  // and 'declined' all fell through to "Pending" -- a signed variation, the
  // strongest thing in the pack, was printed as if nobody had answered.
  const variationStatusChip = (status: string) => {
    if (status === 'signed') return '<span class="chip chip-ok">Signed by main contractor</span>'
    if (status === 'invoiced') return '<span class="chip chip-ok">Signed &middot; on payment application</span>'
    if (status === 'approved') return '<span class="chip">Priced, not yet sent</span>'
    if (status === 'sent') return '<span class="chip chip-warn">Awaiting signature</span>'
    if (status === 'declined') return '<span class="chip chip-bad">Declined by main contractor</span>'
    if (status === 'rejected') return '<span class="chip chip-bad">Rejected</span>'
    return '<span class="chip chip-warn">Not yet priced</span>'
  }
  const aiConfidenceChip = (conf: string | null) => {
    if (!conf) return ''
    const cls = conf === 'high' ? 'chip-warn' : 'chip'
    return `<span class="chip ${cls}">AI ${escapeHtml(conf)} confidence</span>`
  }
  // The drawn signature, as the server drew it from the signer's strokes
  // (lib/variation-document.ts strokesToSvg). Only ever a base64 SVG data URL
  // we produced; anything else in the column is not printed. As an <img> the
  // SVG cannot run script even if it somehow held some.
  const signatureImage = (svg: any) =>
    isDrawnSignature(svg)
      ? `<div style="margin:6px 0;"><img src="${svg}" alt="Signature" style="height:64px;max-width:260px;background:#fff;border:1px solid var(--line);border-radius:4px;padding:4px;"></div>`
      : ''
  const renderVariationCard = (v: any, idx: number) => {
    // The reference the site and the main contractor both use, not a number
    // invented from this report's ordering -- two reports over overlapping
    // periods used to give the same variation different references.
    const ref = Number.isInteger(v.number)
      ? (v.kind === 'daywork' ? 'DW-' : 'VO-') + String(v.number).padStart(3, '0')
      : 'VAR-' + String(idx + 1).padStart(3, '0')
    const time = v.created_at
      ? formatIn(v.created_at, { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })
      : ''
    const sd = v.source_diary
    const sourcePhotos = sd && Array.isArray(sd.photo_urls) ? sd.photo_urls : []
    const sourceVideo = sd?.video_url || null
    const sourceText = sd?.entry_text || null
    const photoHtml = sourcePhotos.map((p: string) => `<img class="thumb" src="${escapeHtml(p)}" alt="">`).join('')
    const raisedBy = v.users?.name || 'Unknown'
    const valueLine = v.approved_value
      ? `Approved value: <strong>${fmtMoney(v.approved_value)}</strong>`
      : v.estimated_value
      ? `Estimated value: ${fmtMoney(v.estimated_value)}`
      : 'Value not set'
    const labourLine = [
      v.labour_hours != null ? `${Number(v.labour_hours)} hours recorded on site` : null,
      v.materials ? `Materials: ${escapeHtml(v.materials)}` : null,
    ].filter(Boolean).map((x: any) => ` &middot; ${x}`).join('')

    // What the other side agreed to, and the hash of exactly what they were
    // shown. This is the part a quantity surveyor argues with, so it carries
    // the name, the time, the figure and the fingerprint.
    const sig = v.signature
    const signatureBlock = !sig
      ? (v.sent_at
          ? `<div class="card-body muted">Sent for signature ${escapeHtml(fmtDateTime(v.sent_at))}${v.sent_to_email ? ' to ' + escapeHtml(v.sent_to_email) : ''} &middot; no answer yet</div>`
          : '')
      : sig.decision === 'signed'
        ? `<div class="ai-box">
          <div class="ai-label">Signed by the main contractor</div>
          <div><strong>${escapeHtml(sig.signer_name || 'Unknown')}</strong>${sig.signer_position ? ' &middot; ' + escapeHtml(sig.signer_position) : ''}</div>
          <div class="muted">${escapeHtml(fmtDateTime(sig.decided_at))}${sig.agreed_pence != null ? ' &middot; agreed ' + fmtMoney(Number(sig.agreed_pence) / 100) : ''}</div>
          ${signatureImage(sig.signature_svg)}
          ${sig.document_sha256 ? `<div class="muted" style="font-family:ui-monospace,Menlo,monospace;font-size:10px;word-break:break-all;">Signed document SHA-256 ${escapeHtml(sig.document_sha256)}</div>` : ''}
        </div>`
        : `<div class="ai-box">
          <div class="ai-label">Declined by the main contractor</div>
          <div><strong>${escapeHtml(sig.signer_name || 'Unknown')}</strong>${sig.signer_position ? ' &middot; ' + escapeHtml(sig.signer_position) : ''}</div>
          <div class="muted">${escapeHtml(fmtDateTime(sig.decided_at))}</div>
          ${sig.decline_reason ? `<div>${escapeHtml(sig.decline_reason)}</div>` : ''}
        </div>`
    return `
      <div class="card ${v.status === 'rejected' ? 'card-bad' : v.status === 'pending' ? 'card-warn' : ''}">
        <div class="card-head">
          <div>
            <div class="card-title"><strong>${ref}</strong> &middot; ${escapeHtml(time)}</div>
            <div class="muted">Raised by ${escapeHtml(raisedBy)}${v.client_requestor ? ' &middot; Client: ' + escapeHtml(v.client_requestor) : ''}</div>
          </div>
          <div style="display:flex;gap:6px;flex-wrap:wrap;">
            ${variationStatusChip(v.status || 'pending')}
            ${v.ai_detected ? aiConfidenceChip(v.ai_confidence) : '<span class="chip">Manually flagged</span>'}
          </div>
        </div>
        <div class="card-body"><strong>${escapeHtml(v.description || '(no description)')}</strong></div>
        <div class="card-body muted">${valueLine}${labourLine}</div>
        ${Array.isArray(v.photo_urls) && v.photo_urls.length > 0 ? `
        <div class="card-body">
          <div class="muted">Photographs taken with the ${v.kind === 'daywork' ? 'daywork sheet' : 'variation'} (${v.photo_urls.length})</div>
          <div class="thumbs">${v.photo_urls.map((p: string) => `<img class="thumb" src="${escapeHtml(p)}" alt="">`).join('')}</div>
        </div>` : ''}
        ${signatureBlock}
        ${sourceText || sourcePhotos.length > 0 || sourceVideo ? `
        <div class="ai-box">
          <div class="ai-label">Source evidence (Diary entry at time of request)</div>
          ${sourceText ? `<div style="margin-bottom:8px;">${escapeHtml(sourceText)}</div>` : ''}
          ${renderVideoBlock(sourceVideo, 'Variation evidence video')}
          ${photoHtml ? `<div class="thumbs">${photoHtml}</div>` : ''}
        </div>` : ''}
        ${v.notes ? `<div class="card-body"><em>Notes: ${escapeHtml(v.notes)}</em></div>` : ''}
      </div>`
  }
  const variationsList = (variations || []) as any[]
  const variationsSigned = variationsList.filter((v: any) => v.status === 'signed' || v.status === 'invoiced').length
  const variationsAwaiting = variationsList.filter((v: any) => v.status === 'approved' || v.status === 'sent').length
  const variationsPending = variationsList.filter((v: any) => v.status === 'pending').length
  const variationsRejected = variationsList.filter((v: any) => v.status === 'rejected' || v.status === 'declined').length
  // Signed value is what the other side agreed, not what we asked for.
  const variationsSignedValue = variationsList.reduce(
    (sum: number, v: any) =>
      sum + (v.signature?.decision === 'signed' && v.signature.agreed_pence != null ? Number(v.signature.agreed_pence) / 100 : 0),
    0,
  )
  const variationsTotalEstimated = variationsList.reduce((sum: number, v: any) => sum + (Number(v.estimated_value) || 0), 0)
  const variationsTotalApproved = variationsList.reduce((sum: number, v: any) => sum + (Number(v.approved_value) || 0), 0)
  const variationsSummary = variationsList.length === 0
    ? '<p class="empty">No variations recorded for this period.</p>'
    : `
      <div class="card">
        <div class="card-body">
          <strong>${variationsList.length} variation${variationsList.length === 1 ? '' : 's'} identified.</strong>
          ${variationsSigned} signed by the main contractor &middot; ${variationsAwaiting} priced, awaiting signature &middot; ${variationsPending} not yet priced &middot; ${variationsRejected} rejected or declined.
          <br>Total estimated value: <strong>${fmtMoney(variationsTotalEstimated)}</strong>${variationsTotalApproved ? ` &middot; Approved value: <strong>${fmtMoney(variationsTotalApproved)}</strong>` : ''}${variationsSignedValue ? ` &middot; Signed value: <strong>${fmtMoney(variationsSignedValue)}</strong>` : ''}
        </div>
      </div>`
  const variationCards = variationsList.length === 0
    ? ''
    : variationsList.map((v: any, i: number) => renderVariationCard(v, i)).join('')

  const defectCards = defects.map((d: any) => {
    const sevClass = d.severity === "critical" ? "bad" : d.severity === "major" ? "warn" : "neutral"
    const stClass = d.status === "open" ? "warn" : d.status === "resolved" ? "ok" : "neutral"
    return `
      <div class="card">
        <div class="card-head">
          <div>
            <div class="card-title">${escapeHtml(d.description || "Defect")}</div>
            <div class="muted">${escapeHtml(d.users?.name || "Unknown")} · ${fmtDateTime(d.created_at)}</div>
          </div>
          <div class="chip-row">
            <span class="chip chip-${sevClass}">${escapeHtml(d.severity || "minor")}</span>
            <span class="chip chip-${stClass}">${escapeHtml(d.status || "open")}</span>
          </div>
        </div>
        ${d.photo_url ? `<img class="evidence" src="${escapeHtml(d.photo_url)}" alt="Defect photo">` : ""}
        ${d.resolution_note ? `<div class="card-body"><strong>Resolution:</strong> ${escapeHtml(d.resolution_note)}<br><span class="muted">Resolved ${fmtDateTime(d.resolved_at)}</span></div>` : ""}
      </div>`
  }).join("") || `<p class="empty">No defects raised in this period.</p>`

  const narrativeHtml = narrative.split(/\n\n+/).map((p) => `<p>${escapeHtml(p)}</p>`).join("")

  // Toolbox talks. The table is ordered so the gap is the thing you see: an
  // unsigned name is printed in the bad colour, and a talk everyone signed
  // still shows its crew size so "3 of 3" is a statement rather than an
  // absence of red.
  const toolboxSigned = toolboxTalks.reduce((n: number, t: any) => n + (t.signatures?.length || 0), 0)
  const toolboxUnsigned = toolboxTalks.reduce((n: number, t: any) => n + (t.outstanding?.length || 0), 0)
  const toolboxExpected = toolboxSigned + toolboxUnsigned
  const toolboxCompliance = toolboxExpected > 0 ? Math.round((toolboxSigned / toolboxExpected) * 100) : 100

  // RAMS. The document hash is printed because it is the difference between
  // "they signed the RAMS" as a claim about a URL and as a claim about a file:
  // the bytes behind a link can be swapped, a sha256 cannot.
  // Incidents. An open one is printed in the bad colour: at the end of a
  // reporting period, "reported and closed" and "reported and still open" are
  // different findings and should not look alike.
  const incidentsOpen = incidents.filter((i: any) => i.status !== "closed")
  const KIND_LABEL: Record<string, string> = {
    near_miss: "Near miss", injury: "Injury", hazard: "Hazard",
  }
  const incidentCards = incidents.length === 0
    ? `<p class="muted">No incidents were reported on this job in this period.</p>`
    : incidents.map((i: any) => {
        const open = i.status !== "closed"
        return `
    <div class="card">
      <h3 class="${open ? "bad" : ""}">${escapeHtml(KIND_LABEL[i.kind] || i.kind)} &mdash; ${open ? escapeHtml(i.status) : "closed"}</h3>
      <div class="muted">
        Happened ${escapeHtml(fmtDateTime(i.occurred_at))} &middot;
        reported by ${escapeHtml(i.reported_by)} ${escapeHtml(fmtDateTime(i.reported_at))}${i.located ? " &middot; location recorded" : ""}
      </div>
      <p>${escapeHtml(i.description)}</p>
      ${(i.photo_urls || []).map((u: string) => `<img src="${escapeHtml(u)}" alt="" style="max-width:220px;border-radius:6px;margin:4px 4px 0 0"/>`).join("")}
      ${i.closure_notes
        ? `<div class="muted"><strong>Closed</strong> by ${escapeHtml(i.closed_by || "unknown")} ${escapeHtml(fmtDateTime(i.closed_at))}</div><p>${escapeHtml(i.closure_notes)}</p>`
        : `<div class="muted bad">Not closed.</div>`}
    </div>`
      }).join("")

  const ramsSignedCount = (rams.signatures || []).length
  const ramsUnsignedCount = (rams.outstanding || []).length
  const ramsExpected = ramsSignedCount + ramsUnsignedCount
  const ramsCompliance = ramsExpected > 0 ? Math.round((ramsSignedCount / ramsExpected) * 100) : null

  // Shifts that began while the gate was failing open. Printed on the Safety
  // page in the bad colour and never merged into the unsigned count: nobody
  // skipped a signature here, the check itself did not run, and an assessor
  // reads those two findings differently.
  const gateSkipped = (signins || []).filter((sn: any) => sn.rams_check === "skipped_error")
  const gateUnrecorded = (signins || []).filter((sn: any) => sn.rams_check == null).length

  const gateSkippedBlock = gateSkipped.length === 0
    ? ""
    : `
    <div class="card">
      <h3 class="bad">${gateSkipped.length} shift${gateSkipped.length === 1 ? "" : "s"} started without a RAMS check</h3>
      <p class="muted">The RAMS lookup was failing at the time, so sign-in was allowed through unverified rather than stopping work across the site. These shifts are not evidence that the method statement was signed.</p>
      <ul>
        ${gateSkipped.map((sn: any) =>
          `<li class="bad">${escapeHtml(sn.users?.name || "Unknown")} &mdash; ${escapeHtml(fmtDateTime(sn.signed_in_at))}</li>`
        ).join("")}
      </ul>
    </div>`

  const gateUnrecordedBlock = gateUnrecorded === 0 || !rams.current
    ? ""
    : `<p class="muted">${gateUnrecorded} shift${gateUnrecorded === 1 ? "" : "s"} in this period predate RAMS checking and carry no record either way.</p>`

  const ramsSection = !rams.current
    ? `<p class="muted bad">No risk assessment or method statement has been uploaded for this job.</p>`
    : `
    <div class="card">
      <h3>${escapeHtml(rams.current.title)} &mdash; version ${escapeHtml(String(rams.current.version))}</h3>
      <div class="muted">Uploaded ${escapeHtml(fmtDateTime(rams.current.created_at))}${rams.current.uploaded_by ? " by " + escapeHtml(rams.current.uploaded_by) : ""}</div>
      <div class="muted">Document SHA-256: <code>${escapeHtml(String(rams.current.document_sha256 || "").slice(0, 32))}&hellip;</code></div>
      ${rams.current.notes ? `<p>${escapeHtml(rams.current.notes)}</p>` : ""}
      <div class="muted"><strong>${ramsSignedCount} of ${ramsExpected}</strong> of the assigned crew have signed this version</div>
      <ul>
        ${(rams.signatures || []).map((sg: any) =>
          `<li>${escapeHtml(sg.name)} &mdash; ${escapeHtml(fmtDateTime(sg.signed_at))}${sg.located ? " &middot; location recorded" : ""}</li>`
        ).join("")}
        ${(rams.outstanding || []).map((o: any) =>
          `<li class="bad">${escapeHtml(o.name)} &mdash; not signed</li>`
        ).join("")}
      </ul>
    </div>
    ${(rams.versions || []).length > 1 ? `
    <h3>Revision history</h3>
    <p class="muted">A revision resets the signatures: a signature on an earlier version does not clear the current one, and sign-in is blocked until the new version is signed.</p>
    <ul>
      ${(rams.versions || []).map((v: any) =>
        `<li>Version ${escapeHtml(String(v.version))} &mdash; ${escapeHtml(fmtDateTime(v.created_at))}${v.superseded_at ? ` (superseded ${escapeHtml(fmtDateTime(v.superseded_at))})` : " <strong>(in force)</strong>"}</li>`
      ).join("")}
    </ul>` : ""}`

  // What this job actually holds. A section with nothing in it becomes one line
  // in the block below rather than a page of zeros -- five empty pages of red
  // and grey zeros read as a failed audit, which is the opposite of the truth
  // when the job simply had no incidents and needed no method statement.
  const hasIncidents = incidents.length > 0
  const hasRams = !!rams.current || gateSkipped.length > 0
  const hasToolbox = toolboxTalks.length > 0
  const hasQa = qa.length > 0
  const hasDefects = defects.length > 0

  const nothingToReport: Array<[string, string]> = []
  if (!hasIncidents) nothingToReport.push(["Incidents", "None recorded"])
  if (!hasRams) nothingToReport.push(["Risk assessment and method statement", "Not required on this job"])
  if (!hasToolbox) nothingToReport.push(["Safety briefings (toolbox talks)", "Not required on this job"])
  if (!hasQa) nothingToReport.push(["Quality compliance", "None recorded"])
  if (!hasDefects) nothingToReport.push(["Defects", "None recorded"])

  const nothingBlock = nothingToReport.length === 0
    ? ""
    : `
  <h2>Nothing to report</h2>
  <p class="muted">These sections hold no records for this job in this period. Nothing here is outstanding or overdue.</p>
  <div class="nothing">
    ${nothingToReport.map(([what, state]) =>
      `<div class="nothing-row"><span class="what">${escapeHtml(what)}</span><span class="state">${escapeHtml(state)}</span></div>`
    ).join("")}
  </div>`

  // A notifiable job with no certificate is the finding, so it is printed
  // rather than left out. The reason is not: this page can go to a client.
  const schemeName = (s: string | null) => (s === "fensa" ? "FENSA" : s === "certass" ? "Certass" : "scheme")
  const schemeSection = job.notifiable !== true || !schemeFeatureEnabled(job.company_id) ? "" : `<section class="page">
  <h2>Building regulations certificate</h2>
  ${schemeRegistration ? `
  ${schemeRegistration.environment === "simulator" ? `<p class="bad"><strong>TEST RECORD. This job has not been registered with any scheme.</strong></p>` : ""}
  <div class="card">
    <h3>${escapeHtml(schemeName(schemeRegistration.scheme))} ${escapeHtml(schemeRegistration.certificate_number)}</h3>
    <div class="muted">Registered ${escapeHtml(fmtDateTime(schemeRegistration.registered_at))} under member ${escapeHtml(schemeRegistration.member_number)}</div>
    <p>${escapeHtml(schemeRegistration.property_address)}</p>
    <div class="muted">${escapeHtml(schemeRegistration.work_type)}: ${schemeRegistration.windows_count} windows, ${schemeRegistration.doors_count} doors. Completed ${escapeHtml(schemeRegistration.completion_date)}.</div>
  </div>` : `<p class="bad"><strong>Notifiable work with no certificate on record.</strong> Registration with ${escapeHtml(schemeName(job.scheme))} has not been completed.</p>`}
  <div class="footer">
    <span>Vantro &middot; getvantro.com</span>
    <span>${refId}</span>
  </div>
</section>`

  const toolboxCards = toolboxTalks.length === 0
    ? `<p class="muted">No toolbox talks were recorded on this job in this period.</p>`
    : toolboxTalks.map((t: any) => {
        const signed = (t.signatures || []).map((sg: any) =>
          `<li>${escapeHtml(sg.name)} &mdash; ${escapeHtml(fmtDateTime(sg.signed_at))}${sg.located ? " &middot; location recorded" : ""}</li>`
        ).join("")
        const outstanding = (t.outstanding || []).map((o: any) =>
          `<li class="bad">${escapeHtml(o.name)} &mdash; not signed</li>`
        ).join("")
        const total = (t.signatures?.length || 0) + (t.outstanding?.length || 0)
        return `
    <div class="card">
      <h3>${escapeHtml(t.title)}</h3>
      <div class="muted">Delivered ${escapeHtml(fmtDateTime(t.delivered_at))}${t.delivered_by ? " by " + escapeHtml(t.delivered_by) : ""}</div>
      ${t.notes ? `<p>${escapeHtml(t.notes)}</p>` : ""}
      ${t.document_url ? `<div class="muted">Briefing document attached</div>` : ""}
      <div class="muted"><strong>${(t.signatures?.length || 0)} of ${total}</strong> signed</div>
      <ul>${signed}${outstanding}</ul>
    </div>`
      }).join("")

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Vantro Audit — ${escapeHtml(job.name)}</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
  :root {
    --teal: #00a87a; --teal-dark: #007a59; --ink: #0f172a; --ink-2: #334155;
    --muted: #64748b; --line: #e2e8f0; --bg: #ffffff; --soft: #f8fafc;
    --warn: #f59e0b; --warn-bg: #fef3c7; --bad: #dc2626; --bad-bg: #fee2e2;
    --ok: #16a34a; --ok-bg: #dcfce7;
  }
  * { box-sizing: border-box; }
  body { margin: 0; padding: 0; background: var(--soft); color: var(--ink);
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Helvetica Neue", Arial, sans-serif;
    font-size: 14px; line-height: 1.5; }
  .page { max-width: 900px; margin: 0 auto; background: var(--bg); padding: 56px 64px;
    box-shadow: 0 0 0 1px var(--line); }
  .page + .page { margin-top: 24px; }
  .cover { padding: 80px 64px; }
  h1 { font-size: 32px; margin: 0 0 8px; letter-spacing: -0.02em; color: var(--ink); }
  h2 { font-size: 20px; margin: 40px 0 16px; padding-bottom: 8px; border-bottom: 2px solid var(--teal);
    color: var(--ink); letter-spacing: -0.01em; }
  h3 { font-size: 14px; text-transform: uppercase; letter-spacing: 0.08em; color: var(--muted);
    margin: 24px 0 8px; font-weight: 600; }
  p { margin: 0 0 12px; }
  .brand-row { display: flex; align-items: center; gap: 12px; margin-bottom: 48px; }
  .logo { width: 36px; height: 36px; background: var(--teal); border-radius: 8px;
    display: flex; align-items: center; justify-content: center; color: white; font-weight: 700; }
  .brand-name { font-weight: 700; font-size: 18px; }
  .brand-sub { color: var(--muted); font-size: 12px; }
  .ref { font-family: ui-monospace, "SF Mono", Menlo, monospace; font-size: 12px;
    color: var(--muted); margin-left: auto; }
  .meta { display: grid; grid-template-columns: 140px 1fr; gap: 8px 16px;
    margin: 24px 0 32px; font-size: 14px; }
  .meta dt { color: var(--muted); font-weight: 500; }
  .meta dd { margin: 0; color: var(--ink); }
  .kpi-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 16px;
    margin: 24px 0 32px; }
  .kpi { padding: 16px; background: var(--soft); border: 1px solid var(--line); border-radius: 8px; }
  .kpi-num { font-size: 28px; font-weight: 700; color: var(--ink); letter-spacing: -0.02em; }
  .kpi-num.bad { color: var(--bad); }
  .kpi-num.warn { color: var(--warn); }
  .kpi-num.ok { color: var(--ok); }
  /* A figure that does not apply. Quieter and smaller than a real number, so a
     glance does not read it as a score of zero. */
  .kpi-num.na { color: var(--muted); font-size: 20px; font-weight: 600; }
  .th-sub { display: block; font-weight: 400; font-size: 10px; color: var(--muted); letter-spacing: 0; text-transform: none; }
  /* The verification strip at the top of page one. */
  .verify-strip { border: 1px solid var(--ok); background: #f2fbf6; border-radius: 8px; padding: 12px 14px; margin: 0 0 18px; }
  .verify-strip strong { display: block; font-size: 14px; color: var(--ink); }
  .verify-strip span { display: block; font-size: 12px; color: var(--muted); margin-top: 3px; }
  .verify-strip code { font-family: ui-monospace, Menlo, monospace; font-size: 12px; color: var(--ink); }
  .verify-strip-warn { border-color: #c48a00; background: #fff8e6; }
  /* Sections with nothing in them: one line each, not a page each. */
  .nothing { border: 1px solid var(--line); border-radius: 8px; padding: 4px 14px; }
  .nothing-row { display: flex; justify-content: space-between; gap: 16px; padding: 9px 0; border-bottom: 1px solid var(--line); font-size: 13px; }
  .nothing-row:last-child { border-bottom: 0; }
  .nothing-row .what { color: var(--ink); }
  .nothing-row .state { color: var(--muted); }
  .kpi-label { font-size: 12px; color: var(--muted); text-transform: uppercase; letter-spacing: 0.05em;
    margin-top: 4px; }
  .narrative { background: var(--soft); border-left: 3px solid var(--teal); padding: 16px 20px;
    margin: 16px 0 32px; border-radius: 0 8px 8px 0; }
  .narrative p:last-child { margin-bottom: 0; }
  .narrative .source { font-size: 11px; color: var(--muted); margin-top: 12px;
    text-transform: uppercase; letter-spacing: 0.06em; }
  table { width: 100%; border-collapse: collapse; margin: 8px 0 16px; font-size: 13px; }
  th { text-align: left; background: var(--soft); padding: 10px 12px; color: var(--muted);
    font-size: 11px; text-transform: uppercase; letter-spacing: 0.05em; font-weight: 600;
    border-bottom: 1px solid var(--line); }
  td { padding: 12px; border-bottom: 1px solid var(--line); vertical-align: top; }
  td.num { text-align: right; font-variant-numeric: tabular-nums; font-weight: 600; }
  .muted { color: var(--muted); font-size: 12px; }
  .chip { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 11px;
    font-weight: 600; text-transform: capitalize; }
  .chip-ok { background: var(--ok-bg); color: var(--ok); }
  .chip-warn { background: var(--warn-bg); color: var(--warn); }
  .chip-bad { background: var(--bad-bg); color: var(--bad); }
  .chip-flag { background: var(--bad-bg); color: var(--bad); }
  .chip-neutral { background: var(--soft); color: var(--ink-2); border: 1px solid var(--line); }
  .chip-row { display: flex; gap: 6px; flex-wrap: wrap; }
  .card { border: 1px solid var(--line); border-radius: 8px; padding: 16px; margin: 12px 0;
    background: var(--bg); }
  .card-bad { border-left: 3px solid var(--bad); }
  .card-warn { border-left: 3px solid var(--warn); }
  .card-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 12px;
    margin-bottom: 8px; }
  .card-title { font-weight: 600; color: var(--ink); margin-bottom: 2px; }
  .card-body { margin: 8px 0; color: var(--ink-2); }
  .bad-note { color: var(--bad); }
  .evidence { max-width: 100%; max-height: 320px; border-radius: 6px; margin-top: 8px;
    border: 1px solid var(--line); display: block; }
  .thumb { width: 80px; height: 80px; object-fit: cover; border-radius: 4px; border: 1px solid var(--line); }
  .thumbs { display: flex; gap: 6px; flex-wrap: wrap; margin-top: 8px; }
  .ai-box { background: linear-gradient(135deg, #f0f9ff, #f8fafc); border: 1px solid #dbeafe;
    border-radius: 6px; padding: 10px 12px; margin: 8px 0; font-size: 13px; color: var(--ink-2); }
  .ai-label { font-size: 10px; text-transform: uppercase; letter-spacing: 0.06em; color: #2563eb;
    font-weight: 700; margin-bottom: 4px; }
  .reply { margin-top: 8px; padding: 8px 12px; background: var(--soft); border-radius: 6px;
    font-size: 13px; color: var(--ink-2); }
  .empty { color: var(--muted); font-style: italic; padding: 16px 0; }
  .video-block { margin: 8px 0; max-width: 600px; }
  .video-player { width: 100%; max-width: 600px; max-height: 360px; border-radius: 6px;
    background: #000; border: 1px solid var(--line); display: block; }
  .video-frame-wrap { position: relative; padding-top: 56.25%; max-width: 600px;
    background: #000; border-radius: 6px; overflow: hidden; border: 1px solid var(--line); }
  .video-frame { position: absolute; inset: 0; width: 100%; height: 100%; border: 0; }
  .video-caption { display: flex; justify-content: space-between; align-items: center;
    margin-top: 4px; font-size: 11px; color: var(--muted); max-width: 600px; }
  .video-label { text-transform: uppercase; letter-spacing: 0.05em; font-weight: 600; }
  .video-link { color: var(--teal); text-decoration: none; font-weight: 600; }
  .video-link:hover { text-decoration: underline; }
  @media print {
    .video-block { page-break-inside: avoid; }
    .video-player, .video-frame-wrap { display: none; }
    .video-caption::before { content: "[Video available — see digital report] "; color: var(--muted); }
  }
  .day-group { margin: 24px 0; }
  .day-group:first-child { margin-top: 8px; }
  .day-header { display: flex; align-items: baseline; justify-content: space-between;
    margin: 0 0 12px; padding-bottom: 6px; border-bottom: 1px solid var(--line); }
  .day-label { font-weight: 700; color: var(--ink); font-size: 13px;
    text-transform: uppercase; letter-spacing: 0.05em; }
  .day-count { color: var(--muted); font-size: 12px; }
  .card-meta { color: var(--muted); font-size: 12px; }
  .card { padding: 12px 16px; margin: 8px 0; }
  .card-head { margin-bottom: 6px; }
  .kpi-grid { grid-template-columns: repeat(3, 1fr) !important; }
  .footer { margin-top: 64px; padding-top: 16px; border-top: 1px solid var(--line);
    color: var(--muted); font-size: 11px; display: flex; justify-content: space-between; }
  .toolbar { position: sticky; top: 0; background: white; border-bottom: 1px solid var(--line);
    padding: 12px 24px; display: flex; gap: 12px; align-items: center; z-index: 10; }
  .btn { padding: 8px 16px; border-radius: 6px; border: 1px solid var(--line); background: white;
    color: var(--ink); font-weight: 600; font-size: 13px; cursor: pointer; }
  .btn-primary { background: var(--teal); color: white; border-color: var(--teal); }
  .btn-primary:hover { background: var(--teal-dark); }
  @media print {
    body { background: white; }
    .toolbar { display: none; }
    .page { box-shadow: none; padding: 32px 24px; max-width: 100%; }
    .page + .page { margin-top: 0; page-break-before: always; }
    h2 { page-break-after: avoid; }
    .card { page-break-inside: avoid; }
  }
  /* Phase 1.4 appendix. The report is otherwise all cards; the administrative
     log is genuinely tabular and reads far worse as cards. */
  .tbl { width: 100%; border-collapse: collapse; font-size: 12px; margin-top: 12px; }
  .tbl th { text-align: left; font-weight: 600; font-size: 10px; text-transform: uppercase;
            letter-spacing: .06em; color: var(--muted); padding: 6px 8px;
            border-bottom: 1px solid var(--line); }
  .tbl td { padding: 6px 8px; border-bottom: 1px solid var(--line); vertical-align: top; }
  .tbl tr:last-child td { border-bottom: 0; }
</style>
</head>
<body>
<div class="toolbar">
  <button class="btn btn-primary" onclick="window.print()">Print / Save as PDF</button>
  <span class="muted">Use your browser's print dialog (Cmd/Ctrl+P) to save as PDF</span>
</div>

<!-- PAGE 1: Cover + Executive Summary -->
<section class="page">
  <div class="brand-row">
    <div class="logo">V</div>
    <div>
      <div class="brand-name">Vantro</div>
      <div class="brand-sub">Field Operations · Audit Report</div>
    </div>
    <div class="ref">${refId}</div>
  </div>

  ${verifyBanner}

  <h1>${escapeHtml(job.name)}</h1>
  <p class="muted">${escapeHtml(job.address || "")}</p>
  ${job.contractor ? `<p class="muted">Contractor: ${escapeHtml(job.contractor)}</p>` : ""}

  <dl class="meta">
    <dt>Period</dt><dd>${escapeHtml(periodStr)}</dd>
    <dt>Generated</dt><dd>${escapeHtml(formatDateTime(generated))}</dd>
    <dt>Produced by</dt><dd>${escapeHtml(company?.name || "Vantro")} · via Vantro</dd>
  </dl>

  <h3>Executive summary</h3>
  <div class="narrative">
    ${narrativeHtml}
    <div class="source">${narrativeIsAI ? "AI-generated summary · Vantro AI Audit Pack" : "Templated summary · Enable AI Audit Pack for AI-generated narrative"}</div>
  </div>

  <h3>Key figures</h3>
  <div class="kpi-grid">
    <div class="kpi"><div class="kpi-num">${signins.length}</div><div class="kpi-label">Sign-ins</div></div>
    <div class="kpi"><div class="kpi-num">${totalHours.toFixed(1)}h</div><div class="kpi-label">Total hours</div></div>
    <div class="kpi"><div class="kpi-num ${qa.length === 0 ? "na" : compliance >= 80 ? "ok" : compliance >= 50 ? "warn" : "bad"}">${qa.length === 0 ? "n/a" : compliance + "%"}</div><div class="kpi-label">QA compliance</div></div>
    <div class="kpi"><div class="kpi-num ${openDefects > 0 ? "bad" : "ok"}">${openDefects}</div><div class="kpi-label">Open defects</div></div>
    <div class="kpi"><div class="kpi-num ${blockers > 0 ? "bad" : ""}">${blockers}</div><div class="kpi-label">Blockers</div></div>
    <div class="kpi"><div class="kpi-num">${diaryShownCount}</div><div class="kpi-label">Diary entries</div></div>
  </div>

  ${integrityBlock}

  <div class="footer">
    <span>Vantro · getvantro.com · CNNCTD Ltd (NI695071)</span>
    <span>${refId}</span>
  </div>
</section>

<!-- PAGE 2: Attendance -->
<section class="page">
  <h2>Attendance &amp; GPS sign-ins</h2>
  <p class="muted">Every recorded shift with location proof, hours, and any system flags. The figure under each time is how far the phone was from the site address at that moment &mdash; "GPS 6m" means the sign-in was taken six metres from the address.</p>
  ${signins.length === 0 ? `<p class="empty">No sign-ins recorded in this period.</p>` : `
  <table>
    <thead><tr><th>Installer</th><th>Signed in <span class="th-sub">time &middot; GPS distance from site</span></th><th>Signed out <span class="th-sub">time &middot; GPS distance from site</span></th><th class="num">Hours</th><th>Flags</th><th>Notes</th></tr></thead>
    <tbody>${attendanceRows}</tbody>
  </table>`}
  <div class="footer">
    <span>Vantro · getvantro.com</span>
    <span>${refId}</span>
  </div>
</section>

<!-- PAGE 3a00: Incidents -->
${hasIncidents ? `<section class="page">
  <h2>Incidents</h2>
  <p class="muted">Near misses, injuries and hazards reported from site, with what was done about each. A near miss reported and closed is a safety system working; one still open at the end of the period is not.</p>
  <div class="kpi-row">
    <div class="kpi"><div class="kpi-num">${incidents.length}</div><div class="kpi-label">Reported</div></div>
    <div class="kpi"><div class="kpi-num ${incidents.filter((i: any) => i.kind === "injury").length === 0 ? "ok" : "bad"}">${incidents.filter((i: any) => i.kind === "injury").length}</div><div class="kpi-label">Injuries</div></div>
    <div class="kpi"><div class="kpi-num">${incidents.filter((i: any) => i.kind === "near_miss").length}</div><div class="kpi-label">Near misses</div></div>
    <div class="kpi"><div class="kpi-num ${incidentsOpen.length === 0 ? "ok" : "bad"}">${incidentsOpen.length}</div><div class="kpi-label">Still open</div></div>
  </div>
  ${incidentCards}
  <div class="footer">
    <span>Vantro &middot; getvantro.com</span>
    <span>${refId}</span>
  </div>
</section>` : ""}

<!-- PAGE 3a0: RAMS -->
${hasRams ? `<section class="page">
  <h2>Risk assessment and method statement</h2>
  <p class="muted">The method statement in force for this job, and every member of the assigned crew who has signed the version currently in force. Sign-in is blocked for anyone who has not.</p>
  <div class="kpi-row">
    <div class="kpi"><div class="kpi-num ${rams.current ? "ok" : "na"}">${rams.current ? "v" + escapeHtml(String(rams.current.version)) : "n/a"}</div><div class="kpi-label">Version in force</div></div>
    <div class="kpi"><div class="kpi-num">${ramsSignedCount}</div><div class="kpi-label">Signed</div></div>
    <div class="kpi"><div class="kpi-num ${ramsUnsignedCount === 0 ? "ok" : "bad"}">${ramsUnsignedCount}</div><div class="kpi-label">Not signed</div></div>
    <div class="kpi"><div class="kpi-num ${ramsCompliance === null ? "na" : ramsCompliance >= 100 ? "ok" : ramsCompliance >= 80 ? "warn" : "bad"}">${ramsCompliance === null ? "n/a" : ramsCompliance + "%"}</div><div class="kpi-label">RAMS compliance</div></div>
    <div class="kpi"><div class="kpi-num ${gateSkipped.length === 0 ? "ok" : "bad"}">${gateSkipped.length}</div><div class="kpi-label">Started unchecked</div></div>
  </div>
  ${gateSkippedBlock}
  ${gateUnrecordedBlock}
  ${ramsSection}
  <div class="footer">
    <span>Vantro &middot; getvantro.com</span>
    <span>${refId}</span>
  </div>
</section>` : ""}

<!-- PAGE 3a: Safety briefings -->
${hasToolbox ? `<section class="page">
  <h2>Safety briefings</h2>
  <p class="muted">Toolbox talks delivered on this job, and every person who signed for one. A name listed as not signed was assigned to the job and has no signature on record.</p>
  <div class="kpi-row">
    <div class="kpi"><div class="kpi-num">${toolboxTalks.length}</div><div class="kpi-label">Talks delivered</div></div>
    <div class="kpi"><div class="kpi-num">${toolboxSigned}</div><div class="kpi-label">Signatures</div></div>
    <div class="kpi"><div class="kpi-num ${toolboxUnsigned === 0 ? "ok" : "bad"}">${toolboxUnsigned}</div><div class="kpi-label">Not signed</div></div>
    <div class="kpi"><div class="kpi-num ${toolboxTalks.length === 0 ? "na" : toolboxCompliance >= 100 ? "ok" : toolboxCompliance >= 80 ? "warn" : "bad"}">${toolboxTalks.length === 0 ? "n/a" : toolboxCompliance + "%"}</div><div class="kpi-label">Briefing compliance</div></div>
  </div>
  ${toolboxCards}
  <div class="footer">
    <span>Vantro &middot; getvantro.com</span>
    <span>${refId}</span>
  </div>
</section>` : ""}

${schemeSection}

<!-- PAGE 3: Quality compliance -->
${hasQa ? `<section class="page">
  <h2>Quality compliance</h2>
  <p class="muted">Pass/fail on every checklist item with photo evidence and AI summaries where available.</p>
  ${qaCards}
  <div class="footer">
    <span>Vantro · getvantro.com</span>
    <span>${refId}</span>
  </div>
</section>` : ""}

<!-- PAGE 4: Site diary -->
<section class="page">
  <h2>Site diary</h2>
  <p class="muted">Daily updates from the team with photos, AI flags, and reply threads.</p>
  ${diaryCards}

  <h2>Variations register</h2>
  <p class="muted">Client-requested scope changes and dayworks captured during the project. Each variation links back to the original diary entry as evidence.</p>
  ${variationsSummary}
  ${variationCards}

  <div class="footer">
    <span>Vantro · getvantro.com</span>
    <span>${refId}</span>
  </div>
</section>

<!-- PAGE 5: Defects -->
${hasDefects ? `<section class="page">
  <h2>Defects</h2>
  <p class="muted">Open and resolved defects with severity, photo evidence, and resolution notes.</p>
  ${defectCards}
  <div class="footer">
    <span>Vantro · getvantro.com · CNNCTD Ltd (NI695071) · Ref ${refId}</span>
    <span>End of report</span>
  </div>
</section>` : ""}

${nothingBlock ? `
<section class="page">
  ${nothingBlock}
  <div class="footer">
    <span>Vantro &middot; getvantro.com &middot; CNNCTD Ltd (NI695071) &middot; Ref ${refId}</span>
    <span>End of report</span>
  </div>
</section>` : ""}

${adminLogSection}
</body>
</html>`
}

/**
 * Repoint media at archived copies. Diary photos are stored as full public
 * URLs, QA and defect media keep a *_path beside the URL, so both shapes have
 * to be handled to cover the same set of files the archiver saw.
 */
function applyArchiveUrls(data: any, map: Record<string, string> | undefined) {
  if (!map || Object.keys(map).length === 0) return

  const base = (process.env.CLOUDFLARE_R2_PUBLIC_URL || "").replace(/\/$/, "")
  const keyOf = (url: string | null | undefined): string | null => {
    if (!url) return null
    if (!/^https?:\/\//i.test(url)) return url
    return base && url.startsWith(base) ? url.slice(base.length + 1) : null
  }

  for (const q of data.qa || []) {
    if (q.photo_path && map[q.photo_path]) q.photo_url = map[q.photo_path]
    if (q.video_path && map[q.video_path]) q.video_url = map[q.video_path]
  }
  for (const d of data.defects || []) {
    if (d.photo_path && map[d.photo_path]) d.photo_url = map[d.photo_path]
    if (d.video_path && map[d.video_path]) d.video_url = map[d.video_path]
  }
  for (const e of data.diary || []) {
    if (Array.isArray(e.photo_urls)) {
      e.photo_urls = e.photo_urls.map((u: string) => {
        const k = keyOf(u)
        return k && map[k] ? map[k] : u
      })
    }
    const vk = keyOf(e.video_url)
    if (vk && map[vk]) e.video_url = map[vk]
  }
}

// ---------------- Route ----------------

export async function GET(request: Request) {
  const service = await createServiceClient()
  const { searchParams } = new URL(request.url)
  const shareToken = searchParams.get("shareToken")

  let companyId: string
  // Who issued this copy, and on which share link if any. Both go into the pack
  // record so an issued report can be traced back to the link it went out on.
  let shareId: string | null = null
  let generatedBy: string | null = null
  let jobId = searchParams.get("jobId")
  let from = searchParams.get("from")
  let to = searchParams.get("to")

  if (shareToken) {
    // Public share access — resolve token to job + company + date range
    const { data: share, error: shareErr } = await service
      .from("audit_shares")
      .select("id, job_id, company_id, date_from, date_to, expires_at, revoked")
      .eq("token", shareToken)
      .maybeSingle()
    if (shareErr || !share) {
      return new NextResponse("This audit link is invalid.", { status: 404, headers: { "Content-Type": "text/plain" } })
    }
    if (share.revoked) {
      return new NextResponse("This audit link has been revoked.", { status: 410, headers: { "Content-Type": "text/plain" } })
    }
    if (share.expires_at && new Date(share.expires_at) < new Date()) {
      return new NextResponse("This audit link has expired.", { status: 410, headers: { "Content-Type": "text/plain" } })
    }
    companyId = share.company_id
    shareId = share.id
    jobId = share.job_id
    if (share.date_from) from = String(share.date_from).slice(0, 10)
    if (share.date_to) to = String(share.date_to).slice(0, 10)
  } else {
    // Admin access — auth user, look up company
    const supabase = await createClient()
    const { data: { user } } = await supabase.auth.getUser()
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    const { data: appUser } = await service.from("users").select("id, company_id, role").eq("auth_user_id", user.id).single()
    if (!appUser) return NextResponse.json({ error: "User not found" }, { status: 403 })
    // Session path only. The share-token path above is the client's link and is
    // unaffected; a signed-in field session does not get the compliance pack.
    if (!isDashboardRole(appUser.role)) return NextResponse.json({ error: "Forbidden" }, { status: 403 })
    companyId = appUser.company_id
    generatedBy = appUser.id || null
  }

  if (!jobId) return NextResponse.json({ error: "jobId required" }, { status: 400 })

  const data = await fetchAuditData(service, companyId, jobId, from, to, { includeAdminLog: true })
  if (!data) return NextResponse.json({ error: "Job not found" }, { status: 404 })

  const aiEnabled = can(toPlan(data.company?.plan), 'aiAudit')
  let narrative = ""
  let narrativeIsAI = false
  // Fair use (lib/usage.ts): at the monthly limit the pack is still complete,
  // with the templated summary instead of the AI one.
  let aiWithinUse = true
  if (aiEnabled && data.company) {
    const metered = { id: companyId, slug: (data.company as any).slug, plan: data.company.plan }
    if (meteredFor(metered)) {
      const allowed = await usageCheck(service, metered, 'audit_narratives', 1)
      if (!allowed.ok) aiWithinUse = false
      else await recordUsage(service, metered, 'audit_narratives', 1)
    }
  }
  if (aiEnabled && aiWithinUse) {
    const ai = await buildAINarrative(data)
    if (ai && ai.trim().length > 0) {
      narrative = ai
      narrativeIsAI = true
    }
  }
  if (!narrative) narrative = buildTemplatedNarrative(data)

  // Phase 1.2: register this pack before rendering, so the reference printed on
  // page 1 resolves at /verify. shareId is set when this was reached through a
  // share link, which is what ties an issued copy to the link it went out on.
  const integrity = await createPackRecord({
    service,
    data,
    companyId,
    jobId,
    viewType: shareToken ? "client" : "compliance",
    generatedBy,
    shareId,
  })

  // Phase 1.3: swap expiring signed URLs for permanent archive copies wherever
  // one exists. Done here, once, over the shared data the renderer is about to
  // walk, rather than at each of the places a photo is drawn -- one substitution
  // point cannot drift out of step with another.
  //
  // A file whose archive copy failed keeps its signed URL: it expires, but it
  // works today, which beats a permanent-looking link to an object that was
  // never written.
  applyArchiveUrls(data, integrity?.archiveUrlByPath)

  const html = renderReport(data, narrative, narrativeIsAI, integrity)
  return new NextResponse(html, {
    status: 200,
    headers: { "Content-Type": "text/html; charset=utf-8" },
  })
}
