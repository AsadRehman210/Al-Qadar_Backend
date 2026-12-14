// Session lifetime rules shared by login, verifyToken and logout.
//
// Every response re-issues the JWT (app.ts), so its own `exp` only bounds
// idle time. `authTime` — when the user actually typed their password — is
// carried unchanged through every re-issue and bounds the whole session.

const DEFAULT_MAX_HOURS = 12;

const maxSessionMs = (): number => {
  const hours = Number(process.env.SESSION_MAX_HOURS);
  return (Number.isFinite(hours) && hours > 0 ? hours : DEFAULT_MAX_HOURS) * 60 * 60 * 1000;
};

/** Claim added to every token at login. */
export const newAuthTime = (): number => Date.now();

/**
 * True when the session must be refused: older than the maximum lifetime,
 * or a token minted before authTime existed (those would otherwise live for
 * ever — one fresh login fixes it).
 */
export const sessionTooOld = (decoded: { authTime?: unknown }): boolean => {
  const authTime = Number(decoded?.authTime);
  if (!Number.isFinite(authTime) || authTime <= 0) return true;
  return Date.now() - authTime > maxSessionMs();
};

/** True when the principal ended all sessions (logout / password change) after this one began. */
export const revokedBy = (
  principal: { sessionsValidAfter?: Date | null } | null | undefined,
  decoded: { authTime?: unknown }
): boolean => {
  const cutoff = principal?.sessionsValidAfter ? new Date(principal.sessionsValidAfter).getTime() : 0;
  return cutoff > 0 && Number(decoded?.authTime) < cutoff;
};
