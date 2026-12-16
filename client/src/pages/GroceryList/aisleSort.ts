// Grouping and ordering the grocery list by where things are in the store.
//
// Aisles come from the store estimate ("Aisle 4", "Produce", "Dairy"). Items
// the store couldn't place fall back to their category, so nothing is lost.
// Order: the household's saved order first, then every other store aisle in
// natural order ("Aisle 2" before "Aisle 10"), then category fallbacks.

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

/** Natural, case-insensitive order: "Aisle 2" < "Aisle 10" < "aisle 11". */
export const compareAisles = (a: string, b: string): number => collator.compare(a, b);

/** Aisle names match regardless of case and spacing ("aisle  7" is "Aisle 7"). */
export const aisleKey = (label: string): string => label.trim().replace(/\s+/g, ' ').toLowerCase();

export interface AisleSource {
  /** Where the store shelves it, if known. */
  aisle?: string | null;
  /** The fallback when the store doesn't know. */
  category?: string | null;
}

/** The aisle to file something under, and whether the store placed it. */
export const aisleOf = (source: AisleSource): { label: string; fromStore: boolean } => {
  const aisle = source.aisle?.trim();
  if (aisle) return { label: aisle.replace(/\s+/g, ' '), fromStore: true };
  return { label: source.category?.trim() || 'Other', fromStore: false };
};

export interface AisleGroup<T> {
  aisle: string;
  /** True when at least one item here was placed by the store (not a category fallback). */
  fromStore: boolean;
  items: T[];
}

/**
 * Groups items by aisle and puts the groups in shopping order.
 * `customOrder` is the household's saved order for this store; aisles in it
 * come first, in that order. Items keep their relative order within a group.
 */
export const groupByAisle = <T>(
  items: T[],
  sourceOf: (item: T) => AisleSource,
  customOrder: string[] = [],
): AisleGroup<T>[] => {
  const groups = new Map<string, AisleGroup<T>>();
  for (const item of items) {
    const { label, fromStore } = aisleOf(sourceOf(item));
    const key = aisleKey(label);
    const group = groups.get(key);
    if (group) {
      group.items.push(item);
      group.fromStore ||= fromStore;
    } else {
      groups.set(key, { aisle: label, fromStore, items: [item] });
    }
  }

  const rank = new Map<string, number>();
  customOrder.forEach((label, i) => {
    const key = aisleKey(label);
    if (!rank.has(key)) rank.set(key, i);
  });

  return Array.from(groups.entries())
    .sort(([keyA, a], [keyB, b]) => {
      const rankA = rank.get(keyA);
      const rankB = rank.get(keyB);
      if (rankA !== undefined || rankB !== undefined) {
        if (rankA === undefined) return 1;
        if (rankB === undefined) return -1;
        return rankA - rankB;
      }
      if (a.fromStore !== b.fromStore) return a.fromStore ? -1 : 1;
      return compareAisles(a.aisle, b.aisle);
    })
    .map(([, group]) => group);
};

/**
 * The order to save after reordering what's on screen: the shown aisles in
 * their new order, followed by previously saved aisles that just aren't on
 * this week's list, so they keep their place for next time.
 */
export const mergeAisleOrder = (shown: string[], saved: string[]): string[] => {
  const seen = new Set(shown.map(aisleKey));
  const rest = saved.filter((label) => {
    const key = aisleKey(label);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return [...shown, ...rest];
};

/** Moves the entry at `index` one place up (-1) or down (+1). Out-of-range moves return the list unchanged. */
export const moveAisle = (order: string[], index: number, delta: -1 | 1): string[] => {
  const target = index + delta;
  if (index < 0 || index >= order.length || target < 0 || target >= order.length) return order;
  const next = [...order];
  [next[index], next[target]] = [next[target], next[index]];
  return next;
};
