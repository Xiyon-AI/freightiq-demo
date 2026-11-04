/**
 * Lightweight in-memory sliding-window rate limiter.
 *
 * Works per server instance (no external store required).  For a demo
 * deployment where we want to prevent abuse without adding infrastructure
 * complexity, this is the right trade-off.
 *
 * Usage:
 *   const result = rateLimit(ip, { limit: 10, windowMs: 60 * 60 * 1000 })
 *   if (!result.allowed) return rateLimitResponse(result)
 */

interface RateLimitOptions {
  /** Maximum number of requests allowed within the window. */
  limit: number
  /** Window size in milliseconds. */
  windowMs: number
}

interface RateLimitResult {
  allowed: boolean
  /** Remaining requests in the current window. */
  remaining: number
  /** Total limit for the window. */
  limit: number
  /** Unix timestamp (seconds) when the oldest request in the window expires. */
  resetAt: number
  /** Seconds to wait before retrying (only set when allowed === false). */
  retryAfter?: number
}

/** timestamp (ms) → timestamps of past requests, keyed by identifier */
const store = new Map<string, number[]>()

/** Prune the global store periodically to avoid unbounded memory growth. */
let lastPrune = Date.now()
function maybePrune(windowMs: number) {
  const now = Date.now()
  if (now - lastPrune < windowMs) return
  lastPrune = now
  const cutoff = now - windowMs
  for (const [key, timestamps] of store) {
    const trimmed = timestamps.filter((t) => t > cutoff)
    if (trimmed.length === 0) store.delete(key)
    else store.set(key, trimmed)
  }
}

/**
 * Check whether the given `identifier` (usually an IP address) is within
 * the rate limit.  Consumes one request slot on each call.
 */
export function rateLimit(
  identifier: string,
  { limit, windowMs }: RateLimitOptions,
): RateLimitResult {
  maybePrune(windowMs)

  const now = Date.now()
  const cutoff = now - windowMs
  const timestamps = (store.get(identifier) ?? []).filter((t) => t > cutoff)

  if (timestamps.length >= limit) {
    // Sort ascending so oldest is first; reset is when that one expires.
    timestamps.sort((a, b) => a - b)
    const oldest = timestamps[0] ?? now
    const resetAt = Math.ceil((oldest + windowMs) / 1000)
    return {
      allowed: false,
      remaining: 0,
      limit,
      resetAt,
      retryAfter: resetAt - Math.floor(now / 1000),
    }
  }

  timestamps.push(now)
  store.set(identifier, timestamps)

  const oldest = timestamps[0] ?? now
  const resetAt = Math.ceil((oldest + windowMs) / 1000)

  return {
    allowed: true,
    remaining: limit - timestamps.length,
    limit,
    resetAt,
  }
}

/**
 * Build a standard 429 Too Many Requests response with RateLimit headers.
 */
export function rateLimitResponse(result: RateLimitResult): Response {
  const waitSeconds = Math.max(1, result.retryAfter ?? 60)
  const waitMinutes = Math.ceil(waitSeconds / 60)
  const waitText =
    waitMinutes > 1
      ? `${waitMinutes} minutes`
      : `${waitSeconds} second${waitSeconds === 1 ? '' : 's'}`

  return Response.json(
    {
      error: `Upload rate limit reached (${result.limit} per hour). Please wait ${waitText} before trying again, or use the instant sample document.`,
    },
    {
      status: 429,
      headers: rateLimitHeaders(result),
    },
  )
}

/**
 * Returns the standard RateLimit-* and Retry-After headers for a given result.
 * Add these to successful responses too so clients can track their quota.
 */
export function rateLimitHeaders(result: RateLimitResult): Record<string, string> {
  const headers: Record<string, string> = {
    'RateLimit-Limit': String(result.limit),
    'RateLimit-Remaining': String(result.remaining),
    'RateLimit-Reset': String(result.resetAt),
    'X-RateLimit-Limit': String(result.limit),
    'X-RateLimit-Remaining': String(result.remaining),
    'X-RateLimit-Reset': String(result.resetAt),
  }
  if (result.retryAfter !== undefined) {
    headers['Retry-After'] = String(result.retryAfter)
  }
  return headers
}

/**
 * Extract the best available IP from a Next.js / Vercel request.
 *
 * Priority:
 *   1. x-forwarded-for  (set by Vercel's edge layer)
 *   2. x-real-ip        (set by some reverse proxies)
 *   3. 'anonymous'      (fallback for environments without headers)
 */
export function getClientIp(req: Request): string {
  const xff = req.headers.get('x-forwarded-for')
  if (xff) {
    // x-forwarded-for can be a comma-separated list; take the first (client) IP.
    const parts = xff.split(',')
    const first = parts[0]?.trim()
    if (first) return first
  }
  const xri = req.headers.get('x-real-ip')
  if (xri) return xri.trim()
  return 'anonymous'
}

