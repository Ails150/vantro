// lib/billing-email.ts
// The emails a company gets about money. Every one ends in a step the company
// can take itself; none says "contact us".

const APP_URL = process.env.NEXT_PUBLIC_APP_URL || "https://app.getvantro.com"

function esc(s: string): string {
  return s.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!)
}

async function send(to: string[], subject: string, html: string): Promise<{ ok: boolean; why?: string }> {
  const key = process.env.RESEND_API_KEY
  if (!key) return { ok: false, why: "RESEND_API_KEY is not set" }
  if (to.length === 0) return { ok: false, why: "no admin email on the company" }
  try {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from: "Vantro <noreply@getvantro.com>", to, subject: subject.slice(0, 200), html }),
    })
    if (!res.ok) return { ok: false, why: `resend ${res.status}: ${(await res.text()).slice(0, 200)}` }
    return { ok: true }
  } catch (err: any) {
    return { ok: false, why: err?.message || String(err) }
  }
}

/** Every active admin and owner of a company, for billing mail. */
export async function companyAdminEmails(service: any, companyId: string): Promise<string[]> {
  const { data } = await service
    .from("users")
    .select("email")
    .eq("company_id", companyId)
    .in("role", ["admin", "superadmin"])
    .eq("is_active", true)
  const out = new Set<string>()
  for (const r of data || []) if (r.email && /@/.test(r.email)) out.add(String(r.email).trim().toLowerCase())
  return [...out]
}

function frame(title: string, body: string, button: { label: string; url: string }): string {
  return `<div style="font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif;max-width:560px;margin:0 auto;color:#0A1A14">
  <h2 style="font-size:20px;margin:0 0 12px">${esc(title)}</h2>
  ${body}
  <p style="margin:24px 0"><a href="${esc(button.url)}" style="display:inline-block;background:#00C896;color:#07100D;padding:12px 22px;border-radius:8px;text-decoration:none;font-weight:700">${esc(button.label)}</a></p>
  <p style="color:#6b7f77;font-size:12px">Vantro &middot; CNNCTD Ltd (trading as Vantro). You get this because you are an admin of this company in Vantro.</p>
</div>`
}

export function paymentFailedEmail(companyName: string, amount: string | null) {
  const subject = `Your Vantro payment did not go through`
  const html = frame(
    "Your payment did not go through",
    `<p style="line-height:1.6">We could not take ${amount ? `<strong>${esc(amount)}</strong>` : "this month's payment"} for <strong>${esc(companyName)}</strong>. This usually means the card has expired or the bank declined it.</p>
     <p style="line-height:1.6">Nothing has stopped: your team can carry on as normal, and every record is safe. Stripe will try the card again over the next few days. To fix it now, update the card in Vantro.</p>
     <p style="line-height:1.6">If it cannot be taken, the subscription ends and Vantro becomes read-only for your company. Nothing is deleted, and you can download everything or resubscribe at any time.</p>`,
    { label: "Update card", url: `${APP_URL}/admin?tab=billing` },
  )
  return { subject, html }
}

export function subscriptionEndedEmail(companyName: string, deleteOn: Date | null) {
  const subject = `Your Vantro subscription has ended`
  const when = deleteOn ? deleteOn.toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" }) : null
  const html = frame(
    "Your subscription has ended",
    `<p style="line-height:1.6">The Vantro subscription for <strong>${esc(companyName)}</strong> has ended, so Vantro is now read-only for your company. Your team cannot record new shifts, diary entries or checks.</p>
     <p style="line-height:1.6">Every record is kept, and you can open and download all of it from Vantro.${when ? ` Unless you resubscribe, it will be deleted on <strong>${esc(when)}</strong>; we will email you before that happens.` : ""}</p>
     <p style="line-height:1.6">To carry on, resubscribe in Vantro. Everything comes back exactly as it was.</p>`,
    { label: "Resubscribe", url: `${APP_URL}/admin?tab=billing` },
  )
  return { subject, html }
}

export async function sendBillingEmail(service: any, companyId: string, mail: { subject: string; html: string }) {
  const to = await companyAdminEmails(service, companyId)
  const result = await send(to, mail.subject, mail.html)
  console.log(`[billing-email] "${mail.subject}" company=${companyId} sent=${result.ok}${result.ok ? "" : " why=" + result.why}`)
  return result
}

export function usageNoticeEmail(
  companyName: string,
  line: { label: string; usedText: string; limitText: string; metric: string },
  level: 80 | 100,
  resets: Date,
  addons: boolean,
) {
  const what = line.label.toLowerCase()
  const reset = resets.toLocaleDateString("en-GB", { day: "numeric", month: "long" })
  const isStorage = line.metric === "storage_bytes"
  const subject = level === 100
    ? `Vantro: ${companyName} has used this month's ${what}`
    : `Vantro: ${companyName} has used 80% of its ${what}`
  const next = isStorage
    ? "New photos and files wait on the phone until there is room."
    : `It resets on ${reset}.`
  const body = level === 100
    ? `<p style="line-height:1.6"><strong>${esc(companyName)}</strong> has used its ${esc(line.limitText)} of ${esc(what)}${isStorage ? "" : " for this month"}. Everything already recorded is kept and nothing is lost. ${esc(next)}</p>`
    : `<p style="line-height:1.6"><strong>${esc(companyName)}</strong> has used ${esc(line.usedText)} of its ${esc(line.limitText)} of ${esc(what)}${isStorage ? "" : " this month"}. ${esc(next)}</p>`
  const html = frame(
    level === 100 ? `You have used this month's ${what}` : `You have used 80% of your ${what}`,
    body + (addons ? `<p style="line-height:1.6">You can add more from Billing in Vantro.</p>` : ""),
    { label: "See usage", url: `${APP_URL}/admin?tab=billing` },
  )
  return { subject, html }
}
