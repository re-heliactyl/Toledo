/** A deletion claim older than this was left by a crash and no longer blocks renewals. */
const DELETION_CLAIM_TTL_MS = 10 * 60 * 1000;

/** Matches renewal rows whose server is not currently being deleted by renewal maintenance. */
export function withoutActiveDeletionClaim(now: Date) {
  return {
    OR: [
      { deletingAt: null },
      { deletingAt: { lt: new Date(now.getTime() - DELETION_CLAIM_TTL_MS) } },
    ],
  };
}
