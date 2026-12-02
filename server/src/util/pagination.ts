export function parseOffsetCursor(cursor: unknown): number {
  const raw = String(cursor ?? '').trim();
  if (!raw) return 0;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : 0;
}

export function paginateSlice<T>(all: T[], cursor: unknown, limit: number): { items: T[]; offset: number; nextCursor: string | null } {
  const safeLimit = Math.max(1, limit);
  const offset = parseOffsetCursor(cursor);
  const items = all.slice(offset, offset + safeLimit);
  const nextCursor = offset + safeLimit < all.length ? String(offset + safeLimit) : null;
  return { items, offset, nextCursor };
}

export function finalizePage<T>(rowsPlusOne: T[], offset: number, limit: number): { items: T[]; nextCursor: string | null } {
  const hasMore = rowsPlusOne.length > limit;
  const items = hasMore ? rowsPlusOne.slice(0, limit) : rowsPlusOne;
  return { items, nextCursor: hasMore ? String(offset + items.length) : null };
}
