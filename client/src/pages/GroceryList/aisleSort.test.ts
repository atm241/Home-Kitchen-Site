import { describe, expect, it } from 'vitest';
import { aisleOf, compareAisles, groupByAisle, mergeAisleOrder, moveAisle } from './aisleSort';

interface Item { name: string; aisle?: string | null; category?: string | null }
const item = (name: string, aisle?: string | null, category?: string | null): Item => ({ name, aisle, category });
const order = (items: Item[], custom?: string[]) =>
  groupByAisle(items, (i) => i, custom).map((g) => g.aisle);

describe('compareAisles', () => {
  it('sorts numbered aisles naturally', () => {
    const labels = ['Aisle 10', 'Aisle 2', 'Aisle 12', 'Aisle 1'];
    expect([...labels].sort(compareAisles)).toEqual(['Aisle 1', 'Aisle 2', 'Aisle 10', 'Aisle 12']);
  });
});

describe('aisleOf', () => {
  it('uses the store aisle when there is one', () => {
    expect(aisleOf({ aisle: ' Aisle  7 ', category: 'Canned Goods' })).toEqual({ label: 'Aisle 7', fromStore: true });
  });

  it('falls back to the category, then Other', () => {
    expect(aisleOf({ aisle: null, category: 'Produce' })).toEqual({ label: 'Produce', fromStore: false });
    expect(aisleOf({ aisle: '  ', category: null })).toEqual({ label: 'Other', fromStore: false });
  });
});

describe('groupByAisle', () => {
  it('puts Aisle 2 before Aisle 10', () => {
    expect(order([item('Rice', 'Aisle 10'), item('Beans', 'Aisle 2'), item('Flour', 'Aisle 1')]))
      .toEqual(['Aisle 1', 'Aisle 2', 'Aisle 10']);
  });

  it('files unplaced items under their category, after the store aisles', () => {
    const groups = groupByAisle(
      [item('Lemons', null, 'Produce'), item('Rice', 'Aisle 4', 'Grains & Pasta'), item('Mystery')],
      (i) => i,
    );
    expect(groups.map((g) => g.aisle)).toEqual(['Aisle 4', 'Other', 'Produce']);
    expect(groups.map((g) => g.fromStore)).toEqual([true, false, false]);
  });

  it('merges a store section with the same-named category fallback', () => {
    const groups = groupByAisle([item('Kale', 'Produce'), item('Lemons', null, 'produce')], (i) => i);
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({ aisle: 'Produce', fromStore: true });
    expect(groups[0].items.map((i) => i.name)).toEqual(['Kale', 'Lemons']);
  });

  it('follows the saved order first, matching case-insensitively', () => {
    const items = [
      item('Rice', 'Aisle 2'),
      item('Kale', 'Produce'),
      item('Milk', 'Dairy'),
      item('Beans', 'Aisle 10'),
      item('Mystery', null, 'Other'),
    ];
    expect(order(items, ['produce', 'Aisle 10', 'Bakery'])).toEqual(['Produce', 'Aisle 10', 'Aisle 2', 'Dairy', 'Other']);
  });

  it('lets a saved order place a category fallback too', () => {
    expect(order([item('Rice', 'Aisle 3'), item('Lemons', null, 'Produce')], ['Produce']))
      .toEqual(['Produce', 'Aisle 3']);
  });
});

describe('reordering', () => {
  it('moves an aisle up or down and ignores moves off the ends', () => {
    const list = ['A', 'B', 'C'];
    expect(moveAisle(list, 1, -1)).toEqual(['B', 'A', 'C']);
    expect(moveAisle(list, 1, 1)).toEqual(['A', 'C', 'B']);
    expect(moveAisle(list, 0, -1)).toBe(list);
    expect(moveAisle(list, 2, 1)).toBe(list);
  });

  it('keeps saved aisles that are not on this week’s list', () => {
    expect(mergeAisleOrder(['Dairy', 'Produce'], ['Produce', 'Bakery', 'dairy', 'Aisle 5']))
      .toEqual(['Dairy', 'Produce', 'Bakery', 'Aisle 5']);
  });
});
