import React, { useEffect, useState } from 'react';
import { errorMessage, storesApi, PriceHistoryEntry } from '../../services/api';
import { formatDate } from '../../utils/dateUtils';
import Icon from '../Icon/Icon';
import styles from './PriceBookDialog.module.css';

interface Props {
  onClose: () => void;
}

const money = (n: number) => `$${n.toFixed(2)}`;

// A malformed date from the server shouldn't take the whole dialog down.
const showDate = (iso: string, pattern: string) => {
  try {
    return formatDate(iso, pattern);
  } catch {
    return iso;
  }
};

// Typing in the search box shouldn't send a request per keystroke.
const SEARCH_DELAY_MS = 250;

/** "Best: $3.49 at Costco · Last: $4.29 at Smith's", or one figure when they're the same. */
const PriceLine: React.FC<{ entry: PriceHistoryEntry }> = ({ entry }) => {
  const sameDeal = entry.best_price === entry.latest_price && entry.best_store === entry.latest_store;
  if (sameDeal) {
    return (
      <span className={styles.prices}>
        <span className={styles.best}>{money(entry.latest_price)}</span> at {entry.latest_store}
      </span>
    );
  }
  return (
    <span className={styles.prices}>
      <span className={styles.best}>Best: {money(entry.best_price)} at {entry.best_store}</span>
      {' · '}
      <span>Last: {money(entry.latest_price)} at {entry.latest_store}</span>
    </span>
  );
};

/**
 * The household's own price book: what each thing cost at each store,
 * recorded automatically from scanned receipts.
 */
const PriceBookDialog: React.FC<Props> = ({ onClose }) => {
  const [query, setQuery] = useState('');
  // Remembers which search the entries answer, so a search with no matches isn't mistaken for an empty book.
  const [result, setResult] = useState<{ query: string; entries: PriceHistoryEntry[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const q = query.trim();
    const timer = setTimeout(() => {
      storesApi.priceHistory(q || undefined)
        .then((r) => { if (!cancelled) { setResult({ query: q, entries: r.data }); setError(null); } })
        .catch((err) => { if (!cancelled) setError(errorMessage(err, "Couldn't load your price book.")); });
    }, q ? SEARCH_DELAY_MS : 0);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [query]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);

  // Nothing recorded at all (as opposed to nothing matching a search).
  const bookIsEmpty = result !== null && result.query === '' && result.entries.length === 0;
  const entries = result?.entries ?? null;

  return (
    <div className={styles.overlay} onClick={onClose}>
      <div
        className={styles.dialog}
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-labelledby="priceBookTitle"
      >
        <div className={styles.header}>
          <h2 id="priceBookTitle">Price book</h2>
          <button type="button" className={styles.close} onClick={onClose} aria-label="Close">
            <Icon name="x" size={18} />
          </button>
        </div>

        {!bookIsEmpty && (
          <div className={styles.searchWrap}>
            <Icon name="search" size={16} className={styles.searchIcon} />
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Find an item"
              aria-label="Search the price book"
              className={styles.search}
              autoFocus
            />
          </div>
        )}

        <div className={styles.body} aria-live="polite">
          {error ? (
            <p className={styles.error} role="alert">{error}</p>
          ) : entries === null ? (
            <p className={styles.muted}>Loading prices…</p>
          ) : bookIsEmpty ? (
            <div className={styles.empty}>
              <Icon name="receipt" size={28} className={styles.emptyIcon} />
              <p><strong>Your price book is empty.</strong></p>
              <p className={styles.muted}>
                Scan a grocery receipt from the Pantry page and every price on it is saved here automatically,
                so over time you'll see what things cost at each store you shop and where they're cheapest.
              </p>
            </div>
          ) : entries.length === 0 ? (
            <p className={styles.muted}>No prices recorded for “{result?.query}” yet.</p>
          ) : (
            <ul className={styles.list}>
              {entries.map((entry) => {
                const open = expanded === entry.ingredient_key;
                const stores = new Set(entry.observations.map((o) => o.store_name)).size;
                return (
                  <li key={entry.ingredient_key} className={styles.entry}>
                    <button
                      type="button"
                      className={styles.entryHead}
                      onClick={() => setExpanded(open ? null : entry.ingredient_key)}
                      aria-expanded={open}
                    >
                      <span className={styles.name}>{entry.ingredient_name}</span>
                      <PriceLine entry={entry} />
                      <span className={styles.meta}>
                        {entry.observations.length} price{entry.observations.length === 1 ? '' : 's'}
                        {stores > 1 ? ` · ${stores} stores` : ''} · last {showDate(entry.latest_on, 'MMM d')}
                      </span>
                    </button>
                    {open && (
                      <table className={styles.history}>
                        <thead>
                          <tr><th>Date</th><th>Store</th><th>Size</th><th>Price</th></tr>
                        </thead>
                        <tbody>
                          {entry.observations.map((o, i) => (
                            <tr key={i}>
                              <td>{showDate(o.observed_on, 'MMM d, yyyy')}</td>
                              <td>{o.store_name}</td>
                              <td>{o.package_size || o.unit || '—'}</td>
                              <td className={styles.num}>{money(o.price)}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </div>
    </div>
  );
};

export default PriceBookDialog;
