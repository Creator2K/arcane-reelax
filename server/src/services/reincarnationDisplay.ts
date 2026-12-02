/** Keep the reincarnation badge data present even when the player is at the level cap. */
export function normalizeReincarnationRound(round: unknown): number {
  return typeof round === 'number' && Number.isInteger(round) && round >= 0 ? round : 0;
}
