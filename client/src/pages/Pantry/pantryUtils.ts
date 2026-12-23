import { pantryApi } from '../../services/api';
import { PantryItem, StorageLocation } from '../../types';
import { parseDate } from '../../utils/dateUtils';

export const STORAGE_LOCATIONS: StorageLocation[] = ['fridge', 'freezer', 'pantry'];

/**
 * Where a lot is kept. Rows saved before storage locations existed only have
 * the frozen flag, so frozen ones count as the freezer and the rest have no
 * known location.
 */
export const storageLocationOf = (item: Pick<PantryItem, 'storage_location' | 'is_frozen'>): StorageLocation | null =>
  item.storage_location ?? (item.is_frozen ? 'freezer' : null);

// Shelf-stable produce that doesn't belong in the fridge.
const COUNTER_PRODUCE = /\b(potato|onion|garlic|shallot|banana|avocado|tomato|squash|pumpkin|yam)/i;

/**
 * Where a freshly bought item most likely goes, for the receipt review
 * screen's default. "Frozen ..." lines go to the freezer; perishables to the
 * fridge; everything else to the pantry.
 */
export const defaultStorageFor = (category: string | null | undefined, name = ''): StorageLocation => {
  if (/\bfrozen\b/i.test(name) || /frozen/i.test(category || '')) return 'freezer';
  switch (category) {
    case 'Dairy':
    case 'Proteins':
      return 'fridge';
    case 'Produce':
      return COUNTER_PRODUCE.test(name) ? 'pantry' : 'fridge';
    default:
      return 'pantry';
  }
};

/**
 * Whether adding stock should start a separate lot instead of topping up an
 * existing one: the ingredient is already on hand, but nowhere with the same
 * location and expiry (e.g. a frozen pack when the fridge already has some).
 */
export const needsNewLot = (
  existing: PantryItem[],
  ingredientId: number,
  location: StorageLocation,
  expirationDate: string,
): boolean => {
  const lots = existing.filter((item) => item.ingredient_id === ingredientId);
  if (lots.length === 0) return false;
  return !lots.some(
    (lot) => storageLocationOf(lot) === location && (lot.expiration_date || '') === expirationDate,
  );
};

// Shelf life comes from the server's shelf_life reference table, which matches
// on the ingredient name first (parmesan keeps far longer than milk) and falls
// back to the category. Returns '' when there's no data for the food.
export const fetchSuggestedExpiry = async (name: string, category?: string): Promise<string> => {
  if (!name.trim()) return '';
  try {
    const response = await pantryApi.suggestedExpiry(name.trim(), category);
    return response.data.expiration_date || '';
  } catch {
    return '';
  }
};

// Expiry dates are calendar days ("2026-11-25"); parseDate reads them as local
// midnight, where new Date() would read UTC midnight and show the day before.
export const formatExpiry = (iso: string) => {
  const d = parseDate(iso);
  const opts: Intl.DateTimeFormatOptions = { month: 'short', day: 'numeric' };
  if (d.getFullYear() !== new Date().getFullYear()) opts.year = 'numeric';
  return d.toLocaleDateString(undefined, opts);
};

export const THAW_LEAD_OPTIONS = [0, 1, 2, 3, 4, 5, 6, 7];
export const thawLeadLabel = (days: number) =>
  days === 0 ? 'On the meal day' : `${days} day${days === 1 ? '' : 's'} before`;

export const CATEGORY_OPTIONS = [
  'Produce',
  'Proteins',
  'Dairy',
  'Grains & Pasta',
  'Canned Goods',
  'Baking',
  'Spices & Seasonings',
  'Condiments & Sauces',
  'Oils & Vinegars',
  'Beverages',
  'Snacks',
  'Other',
];

export const UNIT_OPTIONS: { value: string; label: string }[] = [
  { value: 'cup', label: 'Cup' },
  { value: 'tbsp', label: 'Tablespoon' },
  { value: 'tsp', label: 'Teaspoon' },
  { value: 'oz', label: 'Ounce' },
  { value: 'lb', label: 'Pound' },
  { value: 'g', label: 'Gram' },
  { value: 'kg', label: 'Kilogram' },
  { value: 'ml', label: 'Milliliter' },
  { value: 'l', label: 'Liter' },
  { value: 'count', label: 'Count' },
  { value: 'pack', label: 'Pack' },
  { value: 'can', label: 'Can' },
  { value: 'jar', label: 'Jar' },
  { value: 'bottle', label: 'Bottle' },
];

/** The add-item form's fields, as typed (quantity stays a string until saved). */
export interface NewPantryItem {
  ingredient_name: string;
  quantity: string;
  unit: string;
  category: string;
  is_staple: boolean;
  expiration_date: string;
  /** Kept in step with storage_location: true exactly when it's the freezer. */
  is_frozen: boolean;
  thaw_lead_days: number;
  storage_location: StorageLocation;
  lot_note: string;
}

export const EMPTY_ITEM: NewPantryItem = {
  ingredient_name: '',
  quantity: '',
  unit: 'cup',
  category: 'Other',
  is_staple: false,
  expiration_date: '',
  is_frozen: false,
  thaw_lead_days: 1,
  storage_location: 'pantry',
  lot_note: '',
};

/**
 * The add-item form's state. Lives in the page, not the form, so it survives
 * the form being closed and reopened, and a barcode scan can fill it in.
 */
export interface AddItemDraft {
  item: NewPantryItem;
  // Whether the date was suggested rather than typed, so we can refine our own
  // guess but never overwrite the user's.
  expiryWasSuggested: boolean;
}

export const EMPTY_DRAFT: AddItemDraft = { item: EMPTY_ITEM, expiryWasSuggested: false };

/** Looks up a scanned barcode and turns the product into an add-item draft. Throws if not found. */
export const draftFromBarcode = async (code: string): Promise<{ draft: AddItemDraft; productName: string }> => {
  const { data: product } = await pantryApi.lookupBarcode(code);
  const autoExpiry = await fetchSuggestedExpiry(product.name, product.category);
  return {
    productName: product.name,
    draft: {
      item: {
        ...EMPTY_ITEM,
        ingredient_name: product.name,
        quantity: '1',
        unit: 'pack', // one package, not one egg or one slice
        category: product.category,
        expiration_date: autoExpiry,
      },
      expiryWasSuggested: !!autoExpiry,
    },
  };
};

/** Whole days from today until a calendar date (negative once it's past). */
export const daysUntil = (iso: string): number => {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  return Math.round((parseDate(iso).getTime() - today.getTime()) / 86400000);
};

// Staples below this quantity show as running low.
export const LOW_STOCK_THRESHOLD = 5;
export const isLowStock = (quantity?: number) => (quantity || 0) < LOW_STOCK_THRESHOLD;

export type ExpiryStatus = 'expired' | 'soon' | null;

// Frozen food doesn't go off on the fridge schedule, so it never shows as expiring.
export const getExpiryStatus = (expiration_date?: string, isFrozen?: boolean): ExpiryStatus => {
  if (!expiration_date || isFrozen) return null;
  const now = new Date();
  const exp = parseDate(expiration_date);
  const diffDays = Math.floor((exp.getTime() - now.getTime()) / 86400000);
  if (diffDays < 0) return 'expired';
  if (diffDays <= 5) return 'soon';
  return null;
};
