import React, { useState } from 'react';
import {
  errorMessage,
  errorStatus,
  pantryApi,
  ParsedReceiptItem,
  ReconcileReceiptInput,
  ReconcileReceiptResult,
} from '../../services/api';
import { StorageLocation } from '../../types';
import { getWeekStartDate } from '../../utils/dateUtils';
import { STORAGE_LABEL } from '../../components/StorageBadge/StorageBadge';
import { STORAGE_LOCATIONS, defaultStorageFor } from './pantryUtils';
import styles from './Pantry.module.css';

interface Props {
  onClose: () => void;
  /** The receipt went in; the message sums up what it changed. */
  onAdded: (message: string) => void;
  onError: (message: string) => void;
}

/** A parsed line as it's being reviewed: where it goes and its price as typed. */
interface ReviewItem extends ParsedReceiptItem {
  storage_location: StorageLocation;
  priceText: string;
}

const toReviewItem = (item: ParsedReceiptItem): ReviewItem => ({
  ...item,
  storage_location: defaultStorageFor(item.category, item.name),
  priceText: item.price != null ? item.price.toFixed(2) : '',
});

const parseMoney = (text: string): number | null => {
  const n = parseFloat(text);
  return Number.isFinite(n) && n >= 0 ? n : null;
};

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** "Stocked 8 items, logged 6 prices, checked off 5 grocery items" — zero counts left out. */
const reconcileSummary = (result: ReconcileReceiptResult, loggedTotal: number | null): string => {
  const parts = [`Stocked ${plural(result.stocked_count, 'item')}`];
  if (result.priced_count > 0) parts.push(`logged ${plural(result.priced_count, 'price')}`);
  if (result.checked_off_count > 0) parts.push(`checked off ${plural(result.checked_off_count, 'grocery item')}`);
  if (loggedTotal !== null && result.receipt_id !== null) parts.push(`counted $${loggedTotal.toFixed(2)} toward your budget`);
  return parts.join(', ');
};

/**
 * Photo of a grocery receipt → items to stock, their prices for the price
 * book, the total for the grocery budget, and check-offs on this week's list,
 * all saved in one request. Mounted only while open, so closing it resets it.
 */
const ReceiptScanModal: React.FC<Props> = ({ onClose, onAdded, onError }) => {
  const [receiptPreview, setReceiptPreview] = useState<string | null>(null);
  const [receiptBase64, setReceiptBase64] = useState<string | null>(null);
  const [receiptMediaType, setReceiptMediaType] = useState('image/jpeg');
  const [parsingReceipt, setParsingReceipt] = useState(false);
  const [parsedItems, setParsedItems] = useState<ReviewItem[] | null>(null);
  // Receipt total, read in the same scan. Counted against the grocery budget.
  const [receiptTotal, setReceiptTotal] = useState({ total: '', store: '', date: '', count: true });
  const [checkOffList, setCheckOffList] = useState(true);
  const [saving, setSaving] = useState(false);

  const handleReceiptImageChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setReceiptMediaType(file.type || 'image/jpeg');
    setParsedItems(null);
    const reader = new FileReader();
    reader.onload = (ev) => {
      const dataUrl = ev.target?.result as string;
      setReceiptPreview(dataUrl);
      setReceiptBase64(dataUrl.split(',')[1]);
    };
    reader.readAsDataURL(file);
  };

  const handleParseReceipt = async () => {
    if (!receiptBase64) return;
    setParsingReceipt(true);
    try {
      const response = await pantryApi.parseReceipt({ image: receiptBase64, mediaType: receiptMediaType });
      setParsedItems(response.data.items.map(toReviewItem));
      setReceiptTotal({
        total: response.data.total !== null ? response.data.total.toFixed(2) : '',
        store: response.data.store ?? '',
        date: response.data.purchased_on ?? '',
        count: true,
      });
    } catch (err) {
      // 429 (daily limit) and 503 (API key or credits) carry a message meant for the user.
      const status = errorStatus(err);
      const fallback = 'Failed to parse receipt. Please try a clearer photo.';
      onError(status === 429 || status === 503 ? errorMessage(err, fallback) : fallback);
    } finally {
      setParsingReceipt(false);
    }
  };

  const updateItem = (idx: number, patch: Partial<ReviewItem>) => {
    setParsedItems((prev) => (prev ? prev.map((item, i) => (i === idx ? { ...item, ...patch } : item)) : null));
  };

  const handleRemoveParsedItem = (idx: number) => {
    setParsedItems((prev) => (prev ? prev.filter((_, i) => i !== idx) : null));
  };

  const handleSave = async () => {
    if (!parsedItems || parsedItems.length === 0) return;
    const total = parseMoney(receiptTotal.total);
    const countedTotal = receiptTotal.count && total !== null && total > 0 ? total : null;
    const payload: ReconcileReceiptInput = {
      store_name: receiptTotal.store.trim() || null,
      purchased_on: receiptTotal.date || null,
      total: countedTotal,
      week_start_date: checkOffList ? getWeekStartDate() : null,
      items: parsedItems.map((item) => ({
        ingredient_id: item.ingredient_id,
        name: item.name,
        quantity: item.quantity,
        unit: item.unit,
        category: item.category,
        storage_location: item.storage_location,
        // Frozen food doesn't keep to the fridge date the scan suggested.
        expiration_date: item.storage_location === 'freezer' ? null : item.expiration_date || null,
        price: parseMoney(item.priceText),
        package_size: item.package_size ?? null,
        stock_pantry: true,
      })),
    };
    setSaving(true);
    try {
      const { data } = await pantryApi.reconcileReceipt(payload);
      onAdded(reconcileSummary(data, countedTotal));
    } catch (err) {
      onError(errorMessage(err, 'Failed to save the receipt. Nothing was added.'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className={styles.receiptModalOverlay} onClick={onClose}>
      <div
        className={styles.receiptModal}
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-labelledby="receiptScanTitle"
      >
        <div className={styles.receiptModalHeader}>
          <h2 id="receiptScanTitle">Scan Receipt</h2>
          <button className={styles.receiptModalClose} onClick={onClose} aria-label="Close">×</button>
        </div>

        {!parsedItems ? (
          <div className={styles.receiptPickerSection}>
            <label className={styles.receiptImageLabel}>
              {receiptPreview ? (
                <img src={receiptPreview} alt="Receipt preview" className={styles.receiptPreview} />
              ) : (
                <div className={styles.receiptPickerPlaceholder}>
                  <span className={styles.receiptPickerIcon}>📷</span>
                  <p>Tap to take a photo or upload an image of your receipt</p>
                  <span className={styles.receiptPickerHint}>Supports JPEG, PNG, WebP</span>
                </div>
              )}
              <input
                type="file"
                accept="image/*"
                onChange={handleReceiptImageChange}
                className={styles.receiptFileInput}
                aria-label="Receipt photo"
              />
            </label>
            {receiptPreview && (
              <>
                <button
                  className={styles.parseReceiptButton}
                  onClick={handleParseReceipt}
                  disabled={parsingReceipt}
                >
                  {parsingReceipt ? 'Scanning...' : 'Extract Items from Receipt'}
                </button>
                {parsingReceipt && (
                  <p className={styles.parsingHint}>Analyzing with AI — this takes a few seconds...</p>
                )}
              </>
            )}
          </div>
        ) : parsedItems.length === 0 ? (
          <div className={styles.noParsedItems}>
            <p>No grocery items could be detected.</p>
            <p>Try a clearer photo with better lighting.</p>
            <button className={styles.tryAgainButton} onClick={() => setParsedItems(null)}>
              Try Again
            </button>
          </div>
        ) : (
          <div className={styles.parsedItemsSection}>
            <div className={styles.receiptTotalRow}>
              <label className={styles.receiptTotalField}>
                <span>Receipt total</span>
                <span className={styles.receiptTotalInput}>
                  $
                  <input
                    type="number"
                    inputMode="decimal"
                    min="0"
                    step="0.01"
                    value={receiptTotal.total}
                    placeholder="0.00"
                    aria-label="Receipt total"
                    onChange={(e) => setReceiptTotal({ ...receiptTotal, total: e.target.value })}
                  />
                </span>
              </label>
              <div className={styles.receiptMetaFields}>
                <label className={styles.receiptMetaField}>
                  <span>Store</span>
                  <input
                    value={receiptTotal.store}
                    placeholder="Store name"
                    maxLength={100}
                    onChange={(e) => setReceiptTotal({ ...receiptTotal, store: e.target.value })}
                  />
                </label>
                <label className={styles.receiptMetaField}>
                  <span>Date</span>
                  <input
                    type="date"
                    value={receiptTotal.date}
                    onChange={(e) => setReceiptTotal({ ...receiptTotal, date: e.target.value })}
                  />
                </label>
              </div>
              <label className={styles.receiptCount}>
                <input
                  type="checkbox"
                  checked={receiptTotal.count}
                  onChange={(e) => setReceiptTotal({ ...receiptTotal, count: e.target.checked })}
                />
                Count toward my grocery budget
              </label>
              <label className={styles.receiptCount}>
                <input
                  type="checkbox"
                  checked={checkOffList}
                  onChange={(e) => setCheckOffList(e.target.checked)}
                />
                Also check off matching items on this week's grocery list
              </label>
            </div>
            <p className={styles.parsedCount}>
              Found <strong>{parsedItems.length}</strong> items. Check prices and where each one goes; remove any you don't want.
            </p>
            <div className={styles.parsedList}>
              {parsedItems.map((item, idx) => (
                <div key={idx} className={styles.parsedItem}>
                  <div className={styles.parsedItemInfo}>
                    <span className={styles.parsedItemName}>{item.name}</span>
                    <span className={styles.parsedItemDetails}>
                      {item.quantity} {item.unit} · {item.category}
                      {item.package_size ? ` · ${item.package_size}` : ''}
                    </span>
                    <span className={styles.parsedItemControls}>
                      <label className={styles.parsedItemPrice}>
                        $
                        <input
                          type="number"
                          inputMode="decimal"
                          min="0"
                          step="0.01"
                          value={item.priceText}
                          placeholder="—"
                          aria-label={`Price of ${item.name}`}
                          onChange={(e) => updateItem(idx, { priceText: e.target.value })}
                        />
                      </label>
                      <select
                        className={styles.parsedItemStorage}
                        value={item.storage_location}
                        aria-label={`Where ${item.name} goes`}
                        onChange={(e) => updateItem(idx, { storage_location: e.target.value as StorageLocation })}
                      >
                        {STORAGE_LOCATIONS.map((location) => (
                          <option key={location} value={location}>{STORAGE_LABEL[location]}</option>
                        ))}
                      </select>
                      {item.expiration_date !== null && item.storage_location !== 'freezer' && (
                        <span className={styles.parsedItemExpiryRow}>
                          <label className={styles.parsedItemExpiryLabel} htmlFor={`receipt-exp-${idx}`}>Exp:</label>
                          <input
                            id={`receipt-exp-${idx}`}
                            type="date"
                            value={item.expiration_date || ''}
                            onChange={(e) => updateItem(idx, { expiration_date: e.target.value })}
                            className={styles.parsedItemDateInput}
                          />
                        </span>
                      )}
                    </span>
                  </div>
                  <button
                    className={styles.parsedItemRemove}
                    onClick={() => handleRemoveParsedItem(idx)}
                    title="Remove this item"
                    aria-label={`Remove ${item.name}`}
                  >
                    ×
                  </button>
                </div>
              ))}
            </div>
            <div className={styles.receiptModalActions}>
              <button className={styles.tryAgainButton} onClick={() => setParsedItems(null)}>
                Try Again
              </button>
              <button
                className={styles.addParsedButton}
                onClick={handleSave}
                disabled={saving || parsedItems.length === 0}
              >
                {saving ? 'Saving...' : `Add ${plural(parsedItems.length, 'Item')} to Pantry`}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};

export default ReceiptScanModal;
