import { sql } from 'drizzle-orm';
import { db } from '../db/client.js';

export async function lockPlayerTx(tx: any, playerId: string): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${playerId})::bigint)`);
}

export async function lockPlayersTx(tx: any, playerIds: string[]): Promise<void> {
  const sorted = [...new Set(playerIds.filter(Boolean))].sort();
  for (const playerId of sorted) {
    await lockPlayerTx(tx, playerId);
  }
}

export async function withPlayerLock<T>(
  playerId: string,
  fn: (tx: any) => Promise<T>,
): Promise<T> {
  return db.transaction(async (tx) => {
    await lockPlayerTx(tx, playerId);
    return fn(tx);
  });
}

export async function withPlayersLock<T>(
  playerIds: string[],
  fn: (tx: any) => Promise<T>,
): Promise<T> {
  return db.transaction(async (tx) => {
    await lockPlayersTx(tx, playerIds);
    return fn(tx);
  });
}
