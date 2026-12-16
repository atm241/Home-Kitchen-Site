// Store shelf prices from the official Kroger API, for estimating what the
// grocery list will cost before going shopping. Covers every Kroger banner
// (Kroger, Smith's, Ralphs, Fred Meyer, King Soopers, Fry's, QFC, ...).
//
// No AI is involved: each grocery item's name is sent to Kroger's product
// search at the household's chosen store, and the top relevant result's
// price is used. Results are cached per store + item for a few days, since
// shelf prices change weekly at most.
//
// Setup: create a free app at developer.kroger.com with the "Product" API,
// then set KROGER_CLIENT_ID and KROGER_CLIENT_SECRET in .env. Without them,
// every function here reports "not configured" and the app hides the feature.
import axios, { AxiosError } from 'axios';
import pool from '../config/database';
import { shoppingTerm } from './shoppingTerm';
import type { StoreAdapter, StorePriceMatch } from './storeAdapter';

// Read per call (not at import) so tests can point it at a local fake server.
const api = () => process.env.KROGER_API_BASE || 'https://api.kroger.com/v1';
export const CACHE_DAYS = 3;
const CONCURRENCY = 6;

const http = axios.create({
  timeout: 10000,
  headers: { 'User-Agent': 'SimmerRecipeApp/1.0', Accept: 'application/json' },
});

export function krogerConfigured(): boolean {
  return !!(process.env.KROGER_CLIENT_ID && process.env.KROGER_CLIENT_SECRET);
}

export class KrogerError extends Error {
  constructor(message: string, public status = 502) {
    super(message);
  }
}

let token: { value: string; expiresAt: number } | null = null;

/** Forget the cached access token (tests switch credentials between cases). */
export function resetKrogerToken(): void {
  token = null;
}

async function accessToken(): Promise<string> {
  if (token && Date.now() < token.expiresAt) return token.value;
  if (!krogerConfigured()) throw new KrogerError('Store prices are not set up on this server.', 503);

  const basic = Buffer.from(`${process.env.KROGER_CLIENT_ID}:${process.env.KROGER_CLIENT_SECRET}`).toString('base64');
  try {
    const res = await http.post(
      `${api()}/connect/oauth2/token`,
      new URLSearchParams({ grant_type: 'client_credentials', scope: 'product.compact' }).toString(),
      { headers: { Authorization: `Basic ${basic}`, 'Content-Type': 'application/x-www-form-urlencoded' } }
    );
    const expiresIn = Number(res.data.expires_in) || 1800;
    // Refresh a minute early so a request never goes out with a token that
    // expires mid-flight.
    token = { value: res.data.access_token, expiresAt: Date.now() + (expiresIn - 60) * 1000 };
    return token.value;
  } catch (error) {
    const status = (error as AxiosError).response?.status;
    if (status === 400 || status === 401) {
      throw new KrogerError('The Kroger API credentials on the server were rejected. Check KROGER_CLIENT_ID and KROGER_CLIENT_SECRET.', 503);
    }
    throw new KrogerError("Couldn't reach Kroger right now. Try again in a bit.");
  }
}

async function get<T>(path: string, params: Record<string, string>): Promise<T> {
  const bearer = await accessToken();
  try {
    const res = await http.get(`${api()}${path}`, { params, headers: { Authorization: `Bearer ${bearer}` } });
    return res.data as T;
  } catch (error) {
    const status = (error as AxiosError).response?.status;
    if (status === 401) token = null; // Revoked or expired early; next call re-authenticates.
    if (status === 429) throw new KrogerError('Kroger is rate-limiting requests. Try again later.', 503);
    throw new KrogerError("Couldn't reach Kroger right now. Try again in a bit.");
  }
}

export interface KrogerStore {
  locationId: string;
  name: string;
  chain: string;
  address: string;
}

export async function findStores(zip: string): Promise<KrogerStore[]> {
  const data = await get<{ data: any[] }>('/locations', {
    'filter.zipCode.near': zip,
    'filter.limit': '10',
  });
  return (data.data || []).map((l) => ({
    locationId: String(l.locationId),
    name: String(l.name || l.chain || 'Kroger store'),
    chain: String(l.chain || ''),
    address: [l.address?.addressLine1, l.address?.city, l.address?.state].filter(Boolean).join(', '),
  }));
}

export interface PriceMatch {
  productId: string;
  description: string;
  size: string | null;
  price: number;
  /** Regular shelf price when price is a sale price; otherwise null. */
  regularPrice: number | null;
}

/** Kroger's search wants 3+ characters and at most 8 words. */
function searchTerm(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9\s'-]/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 8)
    .join(' ');
}

/** Normalize the same way for cached lookups and live store searches. */
export function krogerSearchTerm(name: string): string {
  return searchTerm(shoppingTerm(name));
}

/** Crude plural strip used for substring matching: "berries" -> "berr" still matches "strawberry". */
function stem(word: string): string {
  return word.replace(/(ies|es|s)$/, '');
}

/**
 * Pick the first result (Kroger's own relevance order) that has a price and
 * whose description mentions every word of the search, so "salt" doesn't
 * match salted chips. Failing that, every word but a leading qualifier
 * ("dry vermouth" may match "vermouth"). Otherwise no match: Kroger's top
 * result for an unmatched search can be anything ("dry vermouth" returned
 * martini olives), and no price beats a wrong one.
 */
// Store departments that never hold a recipe ingredient. A product only in
// these is skipped: "white wine" once matched stemless wine glasses
// (Kitchen) and "neutral oil" a lip oil (Beauty).
const NON_FOOD = new Set([
  'beauty', 'kitchen', 'home', 'household', 'cleaning products', 'cleaning', 'personal care',
  'health', 'health & beauty', 'pet care', 'pet', 'baby', 'electronics', 'office', 'apparel',
  'garden', 'party', 'toys', 'christmas', 'halloween', 'easter', 'valentine\'s day', 'seasonal',
]);

/**
 * Where the store shelves a product: "Aisle 12" when Kroger gives an aisle
 * number, else its description ("PRODUCE"), else null.
 */
export function extractAisle(product: any): string | null {
  const raw = product?.aisleLocations;
  const locations: any[] = Array.isArray(raw) ? raw : raw ? [raw] : [];
  for (const loc of locations) {
    if (!loc || typeof loc !== 'object') continue;
    const number = loc.number === undefined || loc.number === null ? '' : String(loc.number).trim();
    if (number) return `Aisle ${number}`.slice(0, 100);
    const description = typeof loc.description === 'string' ? loc.description.trim() : '';
    if (description) return description.slice(0, 100);
  }
  return null;
}

function isFood(product: any): boolean {
  const categories: string[] = (product.categories || []).map((c: string) => String(c).toLowerCase());
  return categories.length === 0 || categories.some((c) => !NON_FOOD.has(c));
}

function bestProduct(term: string, products: any[]): StorePriceMatch | null {
  const words = term.split(' ').map(stem).filter((w) => w.length > 1);
  const priced = products
    .filter(isFood)
    .map((p) => {
      const item = (p.items || []).find((i: any) => Number(i?.price?.regular) > 0);
      if (!item) return null;
      const regular = Number(item.price.regular);
      const promo = Number(item.price.promo);
      const onSale = promo > 0 && promo < regular;
      return {
        productId: String(p.productId),
        description: String(p.description || term),
        size: item.size ? String(item.size) : null,
        price: onSale ? promo : regular,
        regularPrice: onSale ? regular : null,
        aisle: extractAisle(p),
      } as StorePriceMatch;
    })
    .filter((p): p is StorePriceMatch => p !== null);
  // Among products that contain every required word, prefer the closest
  // name: fewest extra words once the brand is ignored ("Green Onions" over
  // "Green Onions BBQ Bag", "Garlic" over "Garlic Powder"). Ties keep
  // Kroger's own relevance order.
  const extraWords = (desc: string, required: string[]) =>
    desc.toLowerCase().replace(/^[^®™]*[®™]/, '').split(/[^a-z0-9]+/).filter(Boolean)
      .filter((w) => !required.some((r) => w.startsWith(r))).length;
  const matches = (required: string[]) => {
    const candidates = priced.filter((p) => {
      const desc = p.description.toLowerCase();
      return required.every((w) => desc.includes(w)) && isTheProduct(desc, required[required.length - 1]);
    });
    if (candidates.length === 0) return undefined;
    return candidates.reduce((best, p) =>
      extraWords(p.description, required) < extraWords(best.description, required) ? p : best);
  };
  // Then drop leading describing words one at a time ("full fat coconut
  // milk" -> "coconut milk"), but a 3+ word term never shrinks below two
  // words, so "low sodium soy sauce" can't become just "sauce".
  const minWords = words.length >= 3 ? 2 : 1;
  for (let drop = 0; words.length - drop >= minWords; drop++) {
    const found = matches(words.slice(drop));
    if (found) return found;
  }
  return null;
}

/**
 * False when the searched item is only a flavor or side in the product:
 * "Martini Olives Marinated in Vermouth", "Shrimp & Grits With ... Scallions".
 * A "with" right after the brand is fine ("Private Selection® with Potato
 * Gnocchi"), so a leading brand ending in ® or ™ is ignored.
 */
function isTheProduct(desc: string, headWord: string): boolean {
  const at = desc.indexOf(headWord);
  if (at < 0) return false;
  const before = desc
    .slice(0, at)
    .replace(/^[^®™]*[®™]/, '')
    .trim()
    .replace(/^with\b/, '');
  return !/\b(with|marinated|topped|flavou?red|stuffed|filled|seasoned with|in a)\b|\s&\s/.test(` ${before} `);
}

/** Shortest search Kroger accepts, ignoring spaces. */
export function searchableTerm(term: string): boolean {
  return term.replace(/\s/g, '').length >= 3;
}

/**
 * The store's best match for one item, from the cache when it's fresh.
 * force skips the cache read, so the background refresh can renew a price
 * before it expires.
 */
export async function lookupPrice(
  locationId: string,
  name: string,
  { force = false }: { force?: boolean } = {}
): Promise<StorePriceMatch | null> {
  const term = krogerSearchTerm(name);
  if (!searchableTerm(term)) return null;

  const cached = force ? { rows: [] as any[] } : await pool.query(
    `SELECT product_id, description, size, price, promo_price, aisle FROM kroger_price_cache
     WHERE location_id = $1 AND term = $2 AND fetched_at > CURRENT_TIMESTAMP - ($3 * INTERVAL '1 day')`,
    [locationId, term, CACHE_DAYS]
  );
  if (cached.rows.length > 0) {
    const row = cached.rows[0];
    if (row.price === null) return null;
    const promo = row.promo_price === null ? null : Number(row.promo_price);
    return {
      productId: row.product_id,
      description: row.description,
      size: row.size,
      price: promo ?? Number(row.price),
      regularPrice: promo === null ? null : Number(row.price),
      aisle: row.aisle ?? null,
    };
  }

  const search = async (q: string) =>
    (await get<{ data: any[] }>('/products', {
      'filter.term': q,
      'filter.locationId': locationId,
      'filter.limit': '10',
    })).data || [];
  let products = await search(term);
  // A long term can find nothing at all ("ground sweet paprika"); one retry
  // without the leading word ("sweet paprika") costs a call only on misses.
  const termWords = term.split(' ');
  if (products.length === 0 && termWords.length >= 3) products = await search(termWords.slice(1).join(' '));
  const match = bestProduct(term, products);

  // Cache misses too, so an item Kroger doesn't carry isn't re-searched on
  // every page load. price holds the regular price; promo_price the sale.
  await pool.query(
    `INSERT INTO kroger_price_cache (location_id, term, product_id, description, size, price, promo_price, aisle, fetched_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, CURRENT_TIMESTAMP)
     ON CONFLICT (location_id, term) DO UPDATE SET
       product_id = EXCLUDED.product_id, description = EXCLUDED.description, size = EXCLUDED.size,
       price = EXCLUDED.price, promo_price = EXCLUDED.promo_price, aisle = EXCLUDED.aisle,
       fetched_at = EXCLUDED.fetched_at`,
    [
      locationId, term,
      match?.productId ?? null,
      match?.description?.slice(0, 300) ?? null,
      match?.size?.slice(0, 100) ?? null,
      match ? (match.regularPrice ?? match.price) : null,
      match && match.regularPrice !== null ? match.price : null,
      match?.aisle ?? null,
    ]
  );
  return match;
}

export interface EstimateItem {
  id: number;
  name: string;
  match: StorePriceMatch | null;
}

/** Price each named item at the store, a few lookups at a time. */
export async function priceItems(
  locationId: string,
  items: Array<{ id: number; name: string }>
): Promise<EstimateItem[]> {
  const results: EstimateItem[] = new Array(items.length);
  let next = 0;
  let failures = 0;
  let firstError: unknown = null;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      try {
        results[i] = { ...items[i], match: await lookupPrice(locationId, items[i].name) };
      } catch (error) {
        // One flaky lookup shows that item as unpriced instead of failing
        // the whole estimate. It isn't cached, so the next load retries it.
        failures++;
        firstError = firstError ?? error;
        console.warn(`Kroger lookup failed for "${items[i].name}":`, (error as Error).message);
        results[i] = { ...items[i], match: null };
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, items.length) }, worker));
  if (items.length > 0 && failures === items.length) throw firstError;
  return results;
}

export const krogerAdapter: StoreAdapter = {
  id: 'kroger',
  label: 'Kroger',
  isConfigured: krogerConfigured,
  findStores,
  lookupPrice,
  priceItems,
};
