// The service worker's offline copy of API responses (see service-worker.ts).
// Kept dependency-free so the service worker can import the name without
// pulling axios into its bundle.
export const API_CACHE_NAME = 'api-fallback';

/**
 * Drops every cached API response. Called whenever the session ends, so the
 * next person on this device can't read the last account's data offline.
 */
export function clearApiCache() {
  // Cache Storage is missing outside secure contexts and in some test setups.
  if (typeof caches === 'undefined') return;
  caches.delete(API_CACHE_NAME).catch(() => {});
}
