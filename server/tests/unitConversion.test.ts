import { describe, it, expect } from 'vitest';
import { convertQuantity, convertQuantityForNames, findFoodProfile, normalizeUnit } from '../src/services/unitConversion';

describe('normalizeUnit', () => {
  it('reduces spellings to one canonical unit', () => {
    expect(normalizeUnit('Tablespoons')).toBe('tbsp');
    expect(normalizeUnit('lbs.')).toBe('lb');
    expect(normalizeUnit('Fl. Oz.')).toBe('fl oz');
    expect(normalizeUnit('fluid ounces')).toBe('fl oz');
    expect(normalizeUnit('Liters')).toBe('l');
    expect(normalizeUnit('gallon')).toBe('gal');
    expect(normalizeUnit('ribs')).toBe('stalk');
    expect(normalizeUnit('count')).toBe('unit');
    expect(normalizeUnit('')).toBe('unit');
    expect(normalizeUnit(null)).toBe('unit');
    expect(normalizeUnit('bag')).toBe('bag');
  });
});

describe('convertQuantity', () => {
  it('returns the quantity untouched for the same unit, however it is spelled', () => {
    expect(convertQuantity(3, 'tablespoons', 'TBSP')).toBe(3);
    expect(convertQuantity(2, 'bag', 'bag')).toBe(2);
    expect(convertQuantity(1, null, 'count')).toBe(1);
  });

  it('converts mass to mass', () => {
    expect(convertQuantity(1, 'lb', 'oz')).toBeCloseTo(16, 6);
    expect(convertQuantity(2, 'kg', 'g')).toBe(2000);
    expect(convertQuantity(8, 'oz', 'lb')).toBeCloseTo(0.5, 6);
    expect(convertQuantity(500, 'grams', 'pounds')).toBeCloseTo(1.1023, 4);
  });

  it('converts volume to volume', () => {
    expect(convertQuantity(1, 'tbsp', 'tsp')).toBeCloseTo(3, 4);
    expect(convertQuantity(1, 'cup', 'tbsp')).toBeCloseTo(16, 3);
    expect(convertQuantity(2, 'cups', 'ml')).toBeCloseTo(473.176, 3);
    expect(convertQuantity(1, 'gal', 'qt')).toBeCloseTo(4, 3);
    expect(convertQuantity(1, 'qt', 'pt')).toBeCloseTo(2, 3);
    expect(convertQuantity(1, 'l', 'fl oz')).toBeCloseTo(33.814, 3);
  });

  it('crosses mass and volume with a known density', () => {
    expect(convertQuantity(1, 'cup', 'g', 'all-purpose flour')).toBeCloseTo(120, 3);
    expect(convertQuantity(400, 'g', 'cup', 'sugar')).toBeCloseTo(2, 3);
    expect(convertQuantity(1, 'cup', 'g', 'brown sugar')).toBeCloseTo(220, 3);
    expect(convertQuantity(1, 'l', 'kg', 'water')).toBeCloseTo(1, 6);
    expect(convertQuantity(100, 'ml', 'g', 'olive oil')).toBeCloseTo(92, 3);
    expect(convertQuantity(1, 'cup', 'g', 'honey')).toBeCloseTo(340, 3);
    expect(convertQuantity(1, 'tsp', 'g', 'kosher salt')).toBeCloseTo(6, 1);
    expect(convertQuantity(1, 'cup', 'g', 'freshly grated parmesan')).toBeCloseTo(100, 3);
  });

  it('knows butter sticks', () => {
    expect(convertQuantity(1, 'stick', 'g', 'unsalted butter')).toBeCloseTo(113.4, 3);
    expect(convertQuantity(1, 'stick', 'oz', 'butter')).toBeCloseTo(4, 1);
    expect(convertQuantity(1, 'stick', 'cup', 'butter')).toBeCloseTo(0.5, 2);
    expect(convertQuantity(8, 'tbsp', 'sticks', 'butter')).toBeCloseTo(1, 1);
  });

  it('converts counted items through their typical weight', () => {
    expect(convertQuantity(2, 'count', 'lb', 'chicken breasts')).toBeCloseTo(0.7496, 4);
    expect(convertQuantity(2, 'lb', 'unit', 'boneless, skinless chicken breasts')).toBeCloseTo(5.336, 3);
    expect(convertQuantity(1, 'head', 'cloves', 'garlic')).toBe(10);
    expect(convertQuantity(6, 'cloves', 'head', 'garlic cloves, minced')).toBeCloseTo(0.6, 6);
    expect(convertQuantity(2, 'unit', 'g', 'large eggs')).toBe(100);
    expect(convertQuantity(3, 'ribs', 'g', 'celery')).toBe(120);
    expect(convertQuantity(4, 'slices', 'oz', 'bacon')).toBeCloseTo(3.95, 2);
    expect(convertQuantity(1, 'unit', 'g', 'sweet potato')).toBe(130);
    expect(convertQuantity(1, 'unit', 'g', 'potatoes')).toBe(170);
    expect(convertQuantity(2, 'unit', 'tbsp', 'lemon juice')).toBeCloseTo(6.087, 3);
  });

  it('converts a standard can for any food', () => {
    expect(convertQuantity(1, 'can', 'oz', 'black beans')).toBeCloseTo(14.5, 6);
    expect(convertQuantity(2, 'cans', 'g', 'diced tomatoes')).toBeCloseTo(822.14, 1);
  });

  it("returns null instead of guessing", () => {
    expect(convertQuantity(1, 'cup', 'g')).toBeNull(); // no food, no density
    expect(convertQuantity(1, 'cup', 'g', 'mystery powder')).toBeNull();
    expect(convertQuantity(1, 'bag', 'g', 'spinach')).toBeNull();
    expect(convertQuantity(1, 'tsp', 'clove', 'garlic')).toBeNull();
    expect(convertQuantity(1, 'unit', 'g', 'egg noodles')).toBeNull(); // egg is a modifier here
    expect(convertQuantity(1, 'unit', 'g', 'carrot cake')).toBeNull();
    expect(convertQuantity(Number.NaN, 'g', 'kg')).toBeNull();
    expect(convertQuantity(Infinity, 'g', 'g')).toBeNull();
  });

  it('prefers the longest matching food name', () => {
    expect(findFoodProfile('peanut butter')).toBe(findFoodProfile('creamy peanut butter'));
    expect(findFoodProfile('peanut butter')).not.toBe(findFoodProfile('butter'));
    expect(findFoodProfile('sweet potatoes')).not.toBe(findFoodProfile('potato'));
    expect(findFoodProfile('cream cheese')).not.toBe(findFoodProfile('cheese'));
    expect(findFoodProfile('milk chocolate')).toBeNull();
  });

  it('tries each name until one converts', () => {
    expect(convertQuantityForNames(1, 'cup', 'g', ['mystery', 'flour'])).toBeCloseTo(120, 3);
    expect(convertQuantityForNames(1, 'cup', 'g', [null, undefined])).toBeNull();
    expect(convertQuantityForNames(1, 'cup', 'ml', [])).toBeCloseTo(236.588, 3);
  });
});
