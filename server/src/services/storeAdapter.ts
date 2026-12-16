// What a grocery chain has to provide for shelf prices and aisle routing.
// Kroger is the only one today (see krogerService); another chain plugs in
// by implementing StoreAdapter and being returned from getActiveStoreAdapter.
import type { KrogerStore, PriceMatch } from './krogerService';
import { krogerAdapter } from './krogerService';

/** A priced product, plus where the store shelves it ("Aisle 7", "Produce"). */
export interface StorePriceMatch extends PriceMatch {
  aisle: string | null;
}

export type StoreLocation = KrogerStore;

export interface StorePricedItem {
  id: number;
  name: string;
  match: StorePriceMatch | null;
}

export interface StoreAdapter {
  /** Stable id, e.g. 'kroger'. */
  readonly id: string;
  /** Shown to people, e.g. 'Kroger'. */
  readonly label: string;
  /** False when the server has no credentials for this chain. */
  isConfigured(): boolean;
  findStores(zip: string): Promise<StoreLocation[]>;
  lookupPrice(locationId: string, name: string, opts?: { force?: boolean }): Promise<StorePriceMatch | null>;
  /** Price many items; one failed lookup shows that item unpriced instead of failing the rest. */
  priceItems(locationId: string, items: Array<{ id: number; name: string }>): Promise<StorePricedItem[]>;
}

const ADAPTERS: StoreAdapter[] = [krogerAdapter];

/** The configured store chain, or null when no chain is set up on this server. */
export function getActiveStoreAdapter(): StoreAdapter | null {
  return ADAPTERS.find((adapter) => adapter.isConfigured()) ?? null;
}
