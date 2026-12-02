export const ARCANE_SACRIFICE_FISH_POINTS = {
  common: 1,
  uncommon: 3,
  fine: 5,
  rare: 15,
  epic: 30,
} as const;

export type ArcaneSacrificeFishRarity = keyof typeof ARCANE_SACRIFICE_FISH_POINTS;

const RARITY_ORDER = Object.keys(ARCANE_SACRIFICE_FISH_POINTS) as ArcaneSacrificeFishRarity[];

export interface FishContributionStep {
  rarity: ArcaneSacrificeFishRarity;
  quantity: number;
}

export interface FishContributionPlan {
  steps: FishContributionStep[];
  contributionValue: number;
}

export function targetContributionForSetting(roundTarget: number, setting: number): number {
  if (!Number.isFinite(roundTarget) || roundTarget <= 0) return 0;
  if (setting !== 50 && setting !== 100) return 0;
  return Math.floor(roundTarget * setting / 10_000);
}

export function contributionCapacity(input: {
  roundTarget: number;
  roundProgress: number;
  currentPlayerContribution: number;
  playerLimitPercentage: number;
}): number {
  const { roundTarget, roundProgress, currentPlayerContribution, playerLimitPercentage } = input;
  if (!Number.isFinite(roundTarget) || !Number.isFinite(roundProgress) || !Number.isFinite(currentPlayerContribution)) return 0;
  if (!Number.isFinite(playerLimitPercentage) || playerLimitPercentage <= 0 || playerLimitPercentage > 100) return 0;
  const playerCap = Math.floor(Math.max(0, roundTarget) * playerLimitPercentage / 100);
  const playerRemaining = Math.max(0, playerCap - Math.max(0, currentPlayerContribution));
  const roundRemaining = Math.max(0, roundTarget - Math.max(0, roundProgress));
  return Math.min(playerRemaining, roundRemaining);
}

export function planFishContribution(input: {
  needed: number;
  maximumContribution: number;
  allowedRarities: readonly string[];
  inventoryByRarity: Partial<Record<ArcaneSacrificeFishRarity, number>>;
}): FishContributionPlan | null {
  const needed = Math.ceil(input.needed);
  const maximumContribution = Math.floor(input.maximumContribution);
  if (!Number.isSafeInteger(needed) || needed <= 0 || maximumContribution < needed) return null;

  const allowed = new Set(input.allowedRarities.filter((rarity): rarity is ArcaneSacrificeFishRarity =>
    Object.hasOwn(ARCANE_SACRIFICE_FISH_POINTS, rarity),
  ));
  const rarities = RARITY_ORDER.filter((rarity) => allowed.has(rarity));
  if (rarities.length === 0) return null;

  const inventory = new Map<ArcaneSacrificeFishRarity, number>();
  let totalAvailablePoints = 0;
  for (const rarity of rarities) {
    const quantity = Math.max(0, Math.floor(Number(input.inventoryByRarity[rarity] ?? 0)));
    inventory.set(rarity, quantity);
    totalAvailablePoints += quantity * ARCANE_SACRIFICE_FISH_POINTS[rarity];
  }
  if (totalAvailablePoints < needed) return null;

  const upperBound = Math.min(maximumContribution, needed, totalAvailablePoints);
  let reachable: Array<number[] | null> = Array.from({ length: upperBound + 1 }, () => null);
  reachable[0] = RARITY_ORDER.map(() => 0);

  for (let rarityIndex = 0; rarityIndex < rarities.length; rarityIndex += 1) {
    const rarity = rarities[rarityIndex]!;
    const points = ARCANE_SACRIFICE_FISH_POINTS[rarity];
    const available = Math.min(inventory.get(rarity) ?? 0, Math.floor(upperBound / points));
    if (available <= 0) continue;

    const next: Array<number[] | null> = Array.from({ length: upperBound + 1 }, () => null);
    for (let residue = 0; residue < points && residue <= upperBound; residue += 1) {
      const deque: number[] = [];
      let head = 0;
      const maxIndex = Math.floor((upperBound - residue) / points);

      for (let index = 0; index <= maxIndex; index += 1) {
        const candidateScore = residue + index * points;
        if (reachable[candidateScore] !== null) {
          while (deque.length > head && isPreferredCandidate(
            index,
            deque[deque.length - 1]!,
            residue,
            points,
            reachable,
          )) {
            deque.pop();
          }
          deque.push(index);
        }

        const minimumIndex = index - available;
        while (deque.length > head && deque[head]! < minimumIndex) head += 1;
        if (deque.length === head) continue;

        const priorIndex = deque[head]!;
        const priorScore = residue + priorIndex * points;
        const counts = [...reachable[priorScore]!];
        counts[rarityIndex] = index - priorIndex;
        next[candidateScore] = counts;
      }
    }
    reachable = next;
  }

  const selectedValue = Math.min(needed, upperBound);
  for (let contributionValue = selectedValue; contributionValue >= 1; contributionValue -= 1) {
    const counts = reachable[contributionValue];
    if (!counts) continue;
    const steps = rarities.flatMap((rarity, index) => {
      const quantity = counts[index] ?? 0;
      return quantity > 0 ? [{ rarity, quantity }] : [];
    });
    return { steps, contributionValue };
  }
  return null;
}

function isPreferredCandidate(
  candidateIndex: number,
  incumbentIndex: number,
  residue: number,
  points: number,
  reachable: Array<number[] | null>,
): boolean {
  const candidate = reachable[residue + candidateIndex * points]!;
  const incumbent = reachable[residue + incumbentIndex * points]!;
  for (let index = 0; index < candidate.length; index += 1) {
    if (candidate[index] !== incumbent[index]) return candidate[index]! > incumbent[index]!;
  }
  return candidateIndex > incumbentIndex;
}
