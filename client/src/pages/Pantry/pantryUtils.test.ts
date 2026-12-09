import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getExpiryStatus, isLowStock, thawLeadLabel, THAW_LEAD_OPTIONS } from './pantryUtils';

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
