// lib/pin-setup.ts
//
// A worker's FIRST PIN needs something only their inbox has (owner's decision,
// 10 Dec 2026). It used to need only their email address, so anybody who knew
// the address of an invited worker could choose that worker's PIN first.
//
// No new column. The invite stores a random token in users.pin_reset_token,
// the same column "Forgot PIN" uses, with the same 7-day expiry, and the email
// carries it two ways:
//
//   a link    /installer/reset-pin?token=...&setup=1   works on any phone, in
//             the browser, so it also serves the app already in the stores
//             (1.2.3), which has no box to type a code into
//   a code    six digits derived from the token with HMAC, for the new app's
//             setup screen: email + code + PIN
//
// The code is never stored. Deriving it means one secret per worker (the
// token), so "Forgot PIN" replacing the token also retires the invite code.
// Guessing is limited per address (lib/rate-limit), and a code only works
// with the address it was sent to.

import { createHmac, randomBytes, timingSafeEqual } from "crypto"

export const SETUP_DAYS = 7

export function newSetupToken(): { token: string; expires: string } {
  return {
    token: randomBytes(32).toString("hex"),
    expires: new Date(Date.now() + SETUP_DAYS * 86_400_000).toISOString(),
  }
}

function secret(): string {
  const s = process.env.PIN_SETUP_SECRET || process.env.JWT_SECRET
  if (!s) throw new Error("PIN_SETUP_SECRET or JWT_SECRET must be set")
  return s
}

/** The six-digit code for a setup token. Stable for the token's life. */
export function setupCode(token: string, key = secret()): string {
  const h = createHmac("sha256", key).update("vantro-pin-setup:" + token).digest()
  const n = h.readUInt32BE(0) % 1_000_000
  return String(n).padStart(6, "0")
}

/** Does `code` match the token? Constant-time. */
export function codeMatches(token: string | null | undefined, code: string, key = secret()): boolean {
  if (!token || !/^\d{6}$/.test(code)) return false
  const a = Buffer.from(setupCode(token, key))
  const b = Buffer.from(code)
  return a.length === b.length && timingSafeEqual(a, b)
}

export function setupLink(token: string, base = "https://app.getvantro.com"): string {
  return `${base}/installer/reset-pin?token=${token}&setup=1`
}

/** What any first-PIN attempt without a code or link is told. */
export const CODE_REQUIRED =
  "Enter the 6-digit code from your Vantro invite email, or tap Set your PIN in that email. " +
  "Already have a PIN? Sign in, or tap Forgot PIN. No email? Ask your manager to resend your invite."
