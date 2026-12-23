// lib/rate-limit.ts
//
// One rate limiter, usable from a route handler and from middleware.
//
// WHY IT TALKS TO POSTGREST OVER fetch RATHER THAN USING THE SUPABASE CLIENT.
// Middleware runs in the edge runtime, where `cookies()` and the server client
// built on it do not exist. Rate limiting belongs in middleware -- it is the
// only place that can cover every installer route at once without editing
// thirty files and hoping nobody adds a thirty-first -- so the limiter has to
// work there. A bare fetch to the RPC endpoint works in both runtimes and is
// one round trip either way.
//
// THE CHECK IS ATOMIC. It used to be a count followed by an insert, which meant
// ten concurrent attempts against a limit of three all read zero and all
// proceeded. The limit held against a human and dissolved against a script,
// which is the only caller that matters. check_rate_limit() does both under one
// lock. See 20260916160000_rate_limit_atomic.sql.
//
// IT FAILS OPEN BY DEFAULT, and CLOSED on the routes that hand out or check a
// credential (see limitCredentialRoute below). Failing open is deliberate and
// the opposite of the field token check. A limiter that cannot reach the database and therefore refuses every
// request has turned a database blip into a total outage -- it has performed
// the denial of service it exists to prevent. Every failure is reported to
// Sentry, because a limiter that is silently not limiting is the thing you most
// want to know about.

export type RateLimitResult = {
  allowed: boolean
  /** Hits in the current window, including this one when allowed. */
  hits: number
  /** Seconds until a slot frees up. 0 when allowed. */
  retryAfter: number
  /**
   * True when the check itself failed, so nobody knows how many hits there are.
   * The request was let through, or refused if the caller asked to fail closed.
   */
  degraded?: boolean
}

export type RateLimitOptions = {
  /** Refuse, rather than allow, when the check itself cannot be made. */
  failClosed?: boolean
}

/** How long a caller is told to wait when the limiter is unreachable. */
const UNAVAILABLE_RETRY_SECONDS = 10

/** Report to Sentry if it is loaded, and to the log either way. */
async function report(level: "warning" | "error", message: string, extra: Record<string, unknown>) {
  try {
    // Imported lazily. Pulling @sentry/nextjs in at module scope would drag it
    // into the edge bundle for every request that never trips a limit.
    const Sentry: any = await import("@sentry/nextjs").catch(() => null)
    if (Sentry?.captureMessage) {
      Sentry.captureMessage(message, { level, extra })
      return
    }
  } catch { /* Sentry is a diagnostic, never a dependency of the decision */ }
  if (level === "error") console.error(message, extra)
  else console.warn(message, extra)
}

/**
 * Check a key against its limit, recording the hit if it is allowed.
 *
 * @param key            e.g. "installer:token:<userId>" or "signup:ip:1.2.3.4"
 * @param maxHits        how many are allowed in the window
 * @param windowSeconds  the window length
 */
export async function rateLimit(
  key: string,
  maxHits: number,
  windowSeconds: number,
  { failClosed = false }: RateLimitOptions = {},
): Promise<RateLimitResult> {
  const outcome = failClosed ? "refusing request" : "allowing request"
  const unchecked: RateLimitResult = {
    allowed: !failClosed,
    hits: 0,
    retryAfter: failClosed ? UNAVAILABLE_RETRY_SECONDS : 0,
    degraded: true,
  }
  // Every report below uses this, never the raw key: a key can hold a worker's
  // email address, and the failure paths used to send it to Sentry unmasked.
  const safeKey = redactKey(key)

  const url = process.env.NEXT_PUBLIC_SUPABASE_URL
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY

  if (!url || !serviceKey) {
    await report("error", `[rate-limit] not configured; ${outcome}`, { key: safeKey })
    return unchecked
  }

  try {
    const res = await fetch(`${url}/rest/v1/rpc/check_rate_limit`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        apikey: serviceKey,
        Authorization: `Bearer ${serviceKey}`,
      },
      body: JSON.stringify({
        p_key: key,
        p_max_hits: maxHits,
        p_window_seconds: windowSeconds,
      }),
      // Longer than the SQL function's own 1s lock_timeout, deliberately.
      //
      // The function serialises callers per key, so a burst on one key queues.
      // If the client abort fires first, the wrapper fails OPEN and a flood
      // gets through unlimited -- the limiter failing at exactly the moment it
      // is needed. Letting the database be the one to give up means contention
      // comes back as a refusal instead. Three seconds is the ceiling on how
      // slow the limiter is allowed to make a request.
      signal: AbortSignal.timeout(3000),
    })

    if (!res.ok) {
      await report("error", `[rate-limit] check failed; ${outcome}`, {
        key: safeKey, status: res.status, body: (await res.text()).slice(0, 200),
      })
      return unchecked
    }

    const rows = await res.json()
    const row = Array.isArray(rows) ? rows[0] : rows
    if (!row || typeof row.allowed !== "boolean") {
      await report("error", `[rate-limit] unexpected response; ${outcome}`, { key: safeKey, rows })
      return unchecked
    }

    if (!row.allowed) {
      // A tripped limit is a signal, not noise: it is either an attack or a
      // client stuck in a loop, and both want looking at.
      await report("warning", "[rate-limit] blocked", {
        key: safeKey, hits: row.hits, maxHits, windowSeconds,
      })
    }

    return {
      allowed: row.allowed,
      hits: Number(row.hits) || 0,
      retryAfter: Number(row.retry_after_seconds) || 0,
    }
  } catch (err: any) {
    await report("error", `[rate-limit] check threw; ${outcome}`, {
      key: safeKey, error: err?.message || String(err),
    })
    return unchecked
  }
}

/**
 * The old boolean signature, so the fifteen existing call sites keep working.
 *
 * Kept rather than mass-edited: changing them all in the same commit that
 * changes the mechanism underneath them would make a regression impossible to
 * bisect.
 */
export async function checkRateLimit(
  key: string,
  maxHits: number,
  windowSeconds: number,
): Promise<boolean> {
  return (await rateLimit(key, maxHits, windowSeconds)).allowed
}

export type CredentialLimit = { key: string; max: number; windowSeconds: number }

/**
 * The limiter for routes that hand out or check a credential: sign-in, PIN,
 * password link, recovery code, sign-up and joining.
 *
 * These FAIL CLOSED. The limit is what makes a four-digit PIN safe to have, so
 * "we could not count your attempts" has to mean no. The cost is small: every
 * one of these routes needs the same database a moment later anyway.
 *
 * Returns null to carry on, or the Response to send back.
 *
 * An unreachable limiter is always a 503 that says so, never onBlocked. Two of
 * these routes answer "success" when somebody is over the limit, so as not to
 * reveal who has an account. Saying that during a fault would leave a worker
 * waiting for an email nobody sent. The 503 reveals nothing: it is decided
 * before any account is looked up.
 */
export async function limitCredentialRoute(
  limits: CredentialLimit[],
  onBlocked: (result: RateLimitResult) => Response,
): Promise<Response | null> {
  for (const { key, max, windowSeconds } of limits) {
    const result = await rateLimit(key, max, windowSeconds, { failClosed: true })
    if (result.degraded) return limiterUnavailableResponse(result)
    if (!result.allowed) return onBlocked(result)
  }
  return null
}

function limiterUnavailableResponse(result: RateLimitResult): Response {
  return new Response(
    JSON.stringify({
      error: "We could not process that just now. Please try again in a moment.",
      code: "limiter_unavailable",
      retryAfter: result.retryAfter,
    }),
    {
      status: 503,
      headers: { "Content-Type": "application/json", "Retry-After": String(result.retryAfter) },
    },
  )
}

/**
 * Keys carry identifiers. An email address in a Sentry message is personal data
 * we did not need to send, and a token fragment is a credential. Both are
 * reduced to their shape before they leave the process.
 */
export function redactKey(key: string): string {
  const [bucket, kind, ...rest] = key.split(":")
  const value = rest.join(":")
  if (!kind) return bucket
  // "bucket:<id>", with no kind in the middle.
  if (!value) return `${bucket}:${kind.slice(0, 8)}…`
  if (kind === "ip") return `${bucket}:ip:${value}` // an IP is the thing being blocked
  // By shape as well as by name: setup-pin keys its address under "code", and
  // the first eight characters of an address are most of somebody's name.
  if (kind === "email" || value.includes("@")) {
    const at = value.lastIndexOf("@")
    return at > 0 ? `${bucket}:${kind}:***${value.slice(at)}` : `${bucket}:${kind}:***`
  }
  return `${bucket}:${kind}:${value.slice(0, 8)}…`
}

/** Extract a client IP from a request. */
export function getClientIp(request: Request): string {
  const xff = request.headers.get("x-forwarded-for")
  if (xff) return xff.split(",")[0].trim()
  const real = request.headers.get("x-real-ip")
  if (real) return real.trim()
  return "unknown"
}

/**
 * The 429.
 *
 * Retry-After is the point: without it a client that is looping has no idea how
 * long to wait, and the usual response is to retry immediately and stay
 * blocked. The RateLimit-* headers are the draft IETF spelling, which is what
 * most HTTP clients now look for.
 */
export function rateLimitedResponse(
  result: RateLimitResult,
  maxHits: number,
  message = "Too many requests. Please wait and try again.",
): Response {
  const retryAfter = Math.max(1, result.retryAfter || 1)
  return new Response(JSON.stringify({ error: message, retryAfter }), {
    status: 429,
    headers: {
      "Content-Type": "application/json",
      "Retry-After": String(retryAfter),
      "RateLimit-Limit": String(maxHits),
      "RateLimit-Remaining": "0",
      "RateLimit-Reset": String(retryAfter),
    },
  })
}

// ---------------------------------------------------------------------------
// The limits themselves
// ---------------------------------------------------------------------------
//
// Gathered here rather than scattered through route files so that the whole
// policy can be read at once, and so that a new unauthenticated route has an
// obvious number to reach for instead of inventing one.
//
// They are sized against what the product actually does, not against a round
// number. The installer limit is the one worth explaining: a worker's phone
// signs in, loads jobs, posts a location, uploads a photograph and polls. Sixty
// requests a minute is roughly ten times a busy minute of that, which leaves a
// flaky-network retry loop unbothered and still stops a stolen token being used
// to walk a company's history.

export const LIMITS = {
  /** Per field token. Covers every /api/installer/* route at once. */
  installerToken: { max: 60, windowSeconds: 60 },
  /** Installer traffic with no token at all, by IP. Much tighter. */
  installerAnon: { max: 20, windowSeconds: 60 },
  /** Accepting an invite. A worker does this once. */
  // 100, not 10: a 60-worker CSV import sends one invite per row, and at 10
  // the other 50 failed without a word (the import ignores invite errors).
  invite: { max: 100, windowSeconds: 3600 },
  /** Signature-authenticated webhooks, by IP. Generous: Stripe retries. */
  webhook: { max: 300, windowSeconds: 60 },
  /** A webhook whose signature did NOT verify. Nothing legitimate does this. */
  webhookBadSignature: { max: 10, windowSeconds: 3600 },
  /** Inbound support provisioning, which carries a shared secret. */
  supportProvision: { max: 10, windowSeconds: 3600 },
  /**
   * Signing or declining a variation from an emailed link, by IP. A main
   * contractor signs a handful in a sitting; the token is 256 bits, so this is
   * about stopping a loop, not about guessing.
   */
  variationSign: { max: 30, windowSeconds: 3600 },
} as const
