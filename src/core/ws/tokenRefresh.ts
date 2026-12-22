const TWO_MINUTES_MS = 2 * 60 * 1000;

/**
 * When to refresh a token proactively: the later of 50% of its lifetime (protects short-lived tokens) and 2 minutes
 * before expiry. A 60-second token refreshes at 30s, a 5-minute one at 3min, a 1-hour one at 58min.
 *
 * All timestamps are milliseconds since epoch.
 */
export function calculateTokenRefreshTime(issuedAt: number, expiresAt: number): number {
  const lifetimeMs = expiresAt - issuedAt;
  const halfLifetime = issuedAt + Math.floor(lifetimeMs / 2);
  const twoMinutesBefore = expiresAt - TWO_MINUTES_MS;
  return Math.max(halfLifetime, twoMinutesBefore);
}
