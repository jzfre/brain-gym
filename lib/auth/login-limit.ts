// The app has one shared password and one Node process. By default a single
// global failure budget bounds brute-force attempts without trusting spoofable
// forwarded IP headers. That budget can be exhausted by anyone, which locks the
// owner out too, so a deployment behind a reverse proxy should name the header
// its proxy sets (LOGIN_CLIENT_IP_HEADER): failures are then counted per client
// and the global budget becomes a much higher backstop.
// For multiple replicas, enforce a shared limit at the reverse proxy instead.
const WINDOW_MS = 60_000;
const MAX_FAILURES = 10;
const MAX_GLOBAL_FAILURES_WITH_CLIENTS = 300;
const MAX_TRACKED_CLIENTS = 10_000;

type Budget = { count: number; resetAt: number };
const state = globalThis as typeof globalThis & {
  loginFailures?: { global?: Budget; clients: Map<string, Budget> };
};

/**
 * Identifies the client only when the operator configured a header that the
 * reverse proxy overwrites. Returns null when clients cannot be told apart.
 */
export function loginClientKey(request: Request): string | null {
  const header = process.env.LOGIN_CLIENT_IP_HEADER?.trim();
  if (!header) return null;
  if (!/^[A-Za-z0-9-]+$/.test(header)) {
    throw new Error("LOGIN_CLIENT_IP_HEADER must be an HTTP header name");
  }
  // A proxy that appends to a list puts the address it saw last. Requests that
  // bypass the proxy carry no header and share one "unknown" budget.
  const value = request.headers.get(header)?.split(",").pop()?.trim().toLowerCase();
  return value ? value.slice(0, 64) : "unknown";
}

function retryAfter(entry: Budget | undefined, limit: number, now: number): number {
  if (!entry || entry.resetAt <= now || entry.count < limit) return 0;
  return Math.ceil((entry.resetAt - now) / 1000);
}

export function loginRetryAfter(client: string | null = null, now = Date.now()): number {
  const failures = state.loginFailures;
  if (!failures) return 0;
  if (client === null) return retryAfter(failures.global, MAX_FAILURES, now);
  return Math.max(
    retryAfter(failures.clients.get(client), MAX_FAILURES, now),
    retryAfter(failures.global, MAX_GLOBAL_FAILURES_WITH_CLIENTS, now)
  );
}

function bump(entry: Budget | undefined, now: number): Budget {
  const current = entry && entry.resetAt > now ? entry : { count: 0, resetAt: now + WINDOW_MS };
  current.count += 1;
  return current;
}

export function recordLoginFailure(client: string | null = null, now = Date.now()): void {
  state.loginFailures ??= { clients: new Map<string, Budget>() };
  const failures = state.loginFailures;
  failures.global = bump(failures.global, now);
  if (client === null) return;
  if (!failures.clients.has(client) && failures.clients.size >= MAX_TRACKED_CLIENTS) {
    for (const [key, entry] of failures.clients) {
      if (entry.resetAt <= now) failures.clients.delete(key);
    }
    // Still full within one window: the global backstop covers this client.
    if (failures.clients.size >= MAX_TRACKED_CLIENTS) return;
  }
  failures.clients.set(client, bump(failures.clients.get(client), now));
}
