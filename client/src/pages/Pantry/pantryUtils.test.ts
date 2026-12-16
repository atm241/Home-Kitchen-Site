import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PantryItem } from '../../types';
import {
  daysUntil,
  defaultStorageFor,
  getExpiryStatus,
  isLowStock,
  needsNewLot,
  storageLocationOf,
  thawLeadLabel,
  THAW_LEAD_OPTIONS,
} from './pantryUtils';

vi.mock('../../services/api', () => ({ pantryApi: {} }));

describe('getExpiryStatus', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    // Mid-afternoon local time, so "today" isn't on a day boundary.
    vi.setSystemTime(new Date(2026, 11, 8, 15, 0, 0));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('has nothing to say without a date', () => {
    expect(getExpiryStatus(undefined)).toBeNull();
    expect(getExpiryStatus('')).toBeNull();
  });

  it('leaves fresh food alone', () => {
    expect(getExpiryStatus('2026-12-20')).toBeNull();
  });

  it('flags food that expires within five days', () => {
    expect(getExpiryStatus('2026-12-10')).toBe('soon');
    expect(getExpiryStatus('2026-12-14')).toBe('soon');
  });

  it('treats a date already past as expired', () => {
    expect(getExpiryStatus('2026-12-01')).toBe('expired');
    expect(getExpiryStatus('2026-12-07')).toBe('expired');
  });

  it('never flags frozen food, whatever its date', () => {
    expect(getExpiryStatus('2026-12-01', true)).toBeNull();
    expect(getExpiryStatus('2026-12-10', true)).toBeNull();
  });
});

describe('thawLeadLabel', () => {
  it('reads naturally for each lead time', () => {
    expect(thawLeadLabel(0)).toBe('On the meal day');
    expect(thawLeadLabel(1)).toBe('1 day before');
    expect(thawLeadLabel(3)).toBe('3 days before');
  });

  it('offers same-day up to a week ahead', () => {
    expect(THAW_LEAD_OPTIONS).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
  });
});

describe('isLowStock', () => {
  it('counts a missing quantity as low and five or more as stocked', () => {
    expect(isLowStock(undefined)).toBe(true);
    expect(isLowStock(4.9)).toBe(true);
    expect(isLowStock(5)).toBe(false);
  });
});

describe('storage locations and lots', () => {
  const lot = (extra: Partial<PantryItem>): PantryItem =>
    ({ id: 1, ingredient_id: 11, ingredient_name: 'Chicken', is_staple: false, ...extra });

  it('reads an older frozen row as the freezer, and an older unfrozen one as unknown', () => {
    expect(storageLocationOf({ storage_location: 'fridge', is_frozen: false })).toBe('fridge');
    expect(storageLocationOf({ is_frozen: true })).toBe('freezer');
    expect(storageLocationOf({ is_frozen: false })).toBeNull();
  });

  it('starts a new lot only when the ingredient is on hand somewhere else', () => {
    const fridge = lot({ storage_location: 'fridge', expiration_date: '2026-12-10' });
    expect(needsNewLot([], 11, 'fridge', '')).toBe(false);
    expect(needsNewLot([fridge], 99, 'freezer', '')).toBe(false);
    expect(needsNewLot([fridge], 11, 'fridge', '2026-12-10')).toBe(false);
    expect(needsNewLot([fridge], 11, 'freezer', '')).toBe(true);
    expect(needsNewLot([fridge], 11, 'fridge', '2026-12-20')).toBe(true);
  });

  it('counts whole days to a date', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 8, 23, 30, 0));
    expect(daysUntil('2026-12-08')).toBe(0);
    expect(daysUntil('2026-12-09')).toBe(1);
    expect(daysUntil('2026-12-07')).toBe(-1);
    vi.useRealTimers();
  });
});

describe('defaultStorageFor', () => {
  it('sends perishables to the fridge and frozen lines to the freezer', () => {
    expect(defaultStorageFor('Dairy', 'Milk')).toBe('fridge');
    expect(defaultStorageFor('Proteins', 'Chicken thighs')).toBe('fridge');
    expect(defaultStorageFor('Produce', 'Spinach')).toBe('fridge');
    expect(defaultStorageFor('Produce', 'Frozen peas')).toBe('freezer');
  });

  it('keeps counter produce and dry goods in the pantry', () => {
    expect(defaultStorageFor('Produce', 'Yellow onions')).toBe('pantry');
    expect(defaultStorageFor('Grains & Pasta', 'Rice')).toBe('pantry');
    expect(defaultStorageFor(undefined, 'Mystery item')).toBe('pantry');
  });
});
