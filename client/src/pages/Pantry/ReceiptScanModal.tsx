import React, { useState } from 'react';
import { errorMessage, errorStatus, pantryApi, receiptsApi, ParsedReceiptItem } from '../../services/api';
import styles from './Pantry.module.css';

interface Props {
  onClose: () => void;
  /** Items went into the pantry; the message says how many (and any logged total). */
  onAdded: (message: string) => void;
  onError: (message: string) => void;
}

/**
 * Photo of a grocery receipt → items to add to the pantry, plus the receipt
 * total for the grocery budget. Mounted only while open, so closing it resets it.
 */
const ReceiptScanModal: React.FC<Props> = ({ onClose, onAdded, onError }) => {
  const [receiptPreview, setReceiptPreview] = useState<string | null>(null);
  const [receiptBase64, setReceiptBase64] = useState<string | null>(null);
  const [receiptMediaType, setReceiptMediaType] = useState('image/jpeg');
  const [parsingReceipt, setParsingReceipt] = useState(false);
  const [parsedItems, setParsedItems] = useState<ParsedReceiptItem[] | null>(null);
  // Receipt total, read in the same scan. Counted against the grocery budget.
  const [receiptTotal, setReceiptTotal] = useState({ total: '', store: '', date: '', count: true });
  const [addingReceiptItems, setAddingReceiptItems] = useState(false);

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
      setParsedItems(response.data.items);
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

  const handleRemoveParsedItem = (idx: number) => {
    setParsedItems((prev) => (prev ? prev.filter((_, i) => i !== idx) : null));
  };

  const handleAddParsedItems = async () => {
    if (!parsedItems || parsedItems.length === 0) return;
    setAddingReceiptItems(true);
    try {
      for (const item of parsedItems) {
        await pantryApi.add({
          ingredient_id: item.ingredient_id,
          quantity: item.quantity,
          unit: item.unit,
          is_staple: false,
          expiration_date: item.expiration_date || undefined,
        });
      }
      const total = parseFloat(receiptTotal.total);
      let logged = false;
      if (receiptTotal.count && Number.isFinite(total) && total > 0) {
        await receiptsApi.add({ total, store_name: receiptTotal.store || null, purchased_on: receiptTotal.date || null });
        logged = true;
      }
      onAdded(`Added ${parsedItems.length} items to your pantry${logged ? ` and logged $${total.toFixed(2)}` : ''}`);
    } catch {
      onError('Failed to add some items to pantry');
    } finally {
      setAddingReceiptItems(false);
    }
  };

  return (
    <div className={styles.receiptModalOverlay} onClick={onClose}>
      <div className={styles.receiptModal} onClick={(e) => e.stopPropagation()}>
        <div className={styles.receiptModalHeader}>
          <h2>Scan Receipt</h2>
          <button className={styles.receiptModalClose} onClick={onClose}>×</button>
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
                <span>Receipt total{receiptTotal.store ? ` · ${receiptTotal.store}` : ''}</span>
                <span className={styles.receiptTotalInput}>
                  $
                  <input
                    type="number"
                    inputMode="decimal"
                    min="0"
                    step="0.01"
                    value={receiptTotal.total}
                    placeholder="0.00"
                    onChange={(e) => setReceiptTotal({ ...receiptTotal, total: e.target.value })}
                  />
                </span>
              </label>
              <label className={styles.receiptCount}>
                <input
                  type="checkbox"
                  checked={receiptTotal.count}
                  onChange={(e) => setReceiptTotal({ ...receiptTotal, count: e.target.checked })}
                />
                Count toward my grocery budget
              </label>
            </div>
            <p className={styles.parsedCount}>
              Found <strong>{parsedItems.length}</strong> items. Remove any you don't want.
            </p>
            <div className={styles.parsedList}>
              {parsedItems.map((item, idx) => (
                <div key={idx} className={styles.parsedItem}>
                  <div className={styles.parsedItemInfo}>
                    <span className={styles.parsedItemName}>{item.name}</span>
                    <span className={styles.parsedItemDetails}>
                      {item.quantity} {item.unit} · {item.category}
                    </span>
                    {item.expiration_date !== null && (
                      <span className={styles.parsedItemExpiryRow}>
                        <label className={styles.parsedItemExpiryLabel}>Exp:</label>
                        <input
                          type="date"
                          value={item.expiration_date || ''}
                          onChange={(e) => {
                            const updated = [...parsedItems];
                            updated[idx] = { ...item, expiration_date: e.target.value };
                            setParsedItems(updated);
                          }}
                          className={styles.parsedItemDateInput}
                        />
                      </span>
                    )}
                  </div>
                  <button
                    className={styles.parsedItemRemove}
                    onClick={() => handleRemoveParsedItem(idx)}
                    title="Remove this item"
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
                onClick={handleAddParsedItems}
                disabled={addingReceiptItems || parsedItems.length === 0}
              >
                {addingReceiptItems ? 'Adding...' : `Add ${parsedItems.length} Items to Pantry`}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};

export default ReceiptScanModal;
