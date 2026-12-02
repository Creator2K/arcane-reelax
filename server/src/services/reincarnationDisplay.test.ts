import { describe, expect, it } from 'vitest';
import { normalizeReincarnationRound } from './reincarnationDisplay.js';

describe('reincarnation identity display', () => {
  it.each([0, 1, 3, 20000])('keeps valid round %s at every player level', (round) => {
    expect(normalizeReincarnationRound(round)).toBe(round);
  });

  it.each([null, undefined, -1, 1.5, '3', false])('falls back only for invalid round %s', (round) => {
    expect(normalizeReincarnationRound(round)).toBe(0);
  });
});
