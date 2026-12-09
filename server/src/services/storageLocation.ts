// Where a pantry lot lives, and the default for an ingredient that hasn't
// been placed yet. The fridge list matches migration 018's backfill.

export const STORAGE_LOCATIONS = ['fridge', 'freezer', 'pantry'] as const;
export type StorageLocation = (typeof STORAGE_LOCATIONS)[number];

export const LEFTOVER_LOCATIONS = ['fridge', 'freezer'] as const;
export type LeftoverLocation = (typeof LEFTOVER_LOCATIONS)[number];

const FRIDGE_CATEGORIES = new Set([
  'produce', 'dairy', 'meat', 'poultry', 'seafood', 'protein', 'proteins', 'deli', 'eggs', 'fresh',
]);

export const isStorageLocation = (value: unknown): value is StorageLocation =>
  typeof value === 'string' && (STORAGE_LOCATIONS as readonly string[]).includes(value);

export const isLeftoverLocation = (value: unknown): value is LeftoverLocation =>
  typeof value === 'string' && (LEFTOVER_LOCATIONS as readonly string[]).includes(value);

/** Fresh categories go in the fridge; everything else on the shelf. */
export function inferStorageLocation(category: string | null | undefined): 'fridge' | 'pantry' {
  return FRIDGE_CATEGORIES.has(String(category ?? '').trim().toLowerCase()) ? 'fridge' : 'pantry';
}

/** Default days a leftover keeps: 4 in the fridge, 90 in the freezer. */
export const leftoverShelfDays = (location: LeftoverLocation) => (location === 'freezer' ? 90 : 4);

/** Order lots are used in: fridge first, then pantry, then freezer. */
export function locationRank(row: { storage_location?: string | null; is_frozen?: boolean | null }): number {
  const location = row.storage_location ?? (row.is_frozen ? 'freezer' : 'pantry');
  return location === 'fridge' ? 0 : location === 'pantry' ? 1 : 2;
}
