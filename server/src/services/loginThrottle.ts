/**
 * Login throttling (multi-user-system G-5, 需求 3 AC 12). In memory, per server process, no dependency.
 *
 * Failed logins (wrong password or unknown username) are counted in fixed 15-minute windows under three keys:
 *   - client + username: 5 failures  → that client cannot try that username until the window ends
 *   - client:            20 failures → that client cannot log in at all until the window ends
 *   - username:          50 failures → nobody can log in as that username until the window ends
 * The per-username cap bounds guessing from many addresses; it is high so one client cannot lock others out.
 * A blocked attempt is answered 429 TOO_MANY_ATTEMPTS with Retry-After, before the account is read or a
 * password is compared, and is not counted again. A successful login clears that client + username counter.
 * `client` is `req.ip`; behind a proxy on loopback or a private network it is the forwarded client address
 * (index.ts `trust proxy`).
 */
export const LOGIN_WINDOW_MS = 15 * 60 * 1000;
export const LOGIN_LIMITS = { clientUser: 5, client: 20, user: 50 } as const;

interface Counter { failures: number; windowStart: number }
const counters = new Map<string, Counter>();

function keys(client: string, username: string): Array<[string, number]> {
  const u = String(username ?? '').trim().toLowerCase();
  return [[`cu:${client}|${u}`, LOGIN_LIMITS.clientUser], [`c:${client}`, LOGIN_LIMITS.client], [`u:${u}`, LOGIN_LIMITS.user]];
}
function current(key: string, now: number): Counter | undefined {
  const c = counters.get(key);
  if (c && now - c.windowStart >= LOGIN_WINDOW_MS) { counters.delete(key); return undefined; }
  return c;
}

/** Seconds until the caller may try again, or 0 when the attempt may proceed. */
export function loginRetryAfterSeconds(client: string, username: string, now = Date.now()): number {
  let wait = 0;
  for (const [key, limit] of keys(client, username)) {
    const c = current(key, now);
    if (c && c.failures >= limit) wait = Math.max(wait, Math.ceil((c.windowStart + LOGIN_WINDOW_MS - now) / 1000));
  }
  return wait;
}

export function recordLoginFailure(client: string, username: string, now = Date.now()): void {
  for (const [key] of keys(client, username)) {
    const c = current(key, now);
    if (c) c.failures += 1; else counters.set(key, { failures: 1, windowStart: now });
  }
  if (counters.size > 50_000) { // bound memory: drop expired windows
    for (const [k, c] of counters) if (now - c.windowStart >= LOGIN_WINDOW_MS) counters.delete(k);
  }
}

export function recordLoginSuccess(client: string, username: string): void {
  counters.delete(keys(client, username)[0][0]);
}

/** Tests only. */
export function resetLoginThrottle(): void { counters.clear(); }
