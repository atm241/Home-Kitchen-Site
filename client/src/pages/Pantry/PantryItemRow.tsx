import React from 'react';
import { PantryItem } from '../../types';
import Icon from '../../components/Icon/Icon';
import StorageBadge from '../../components/StorageBadge/StorageBadge';
import { fetchSuggestedExpiry, formatExpiry, getExpiryStatus, isLowStock, storageLocationOf } from './pantryUtils';
import styles from './Pantry.module.css';

interface Props {
  item: PantryItem;
  /**
   * The date being typed when this row is editing its expiry in place, else
   * null. Only one row edits at a time, so the page holds that state.
   */
  expiryEditValue: string | null;
  onStartExpiryEdit: () => void;
  onExpiryValueChange: (value: string) => void;
  onSaveExpiry: () => void;
  onCancelExpiryEdit: () => void;
  lowStockMenuOpen: boolean;
  onToggleLowStockMenu: () => void;
  onAddToGrocery: () => void;
  onEdit: () => void;
  onRemove: () => void;
}

/** One pantry item: name and badges, quantity, expiry (editable in place), and its actions. */
const PantryItemRow: React.FC<Props> = ({
  item,
  expiryEditValue,
  onStartExpiryEdit,
  onExpiryValueChange,
  onSaveExpiry,
  onCancelExpiryEdit,
  lowStockMenuOpen,
  onToggleLowStockMenu,
  onAddToGrocery,
  onEdit,
  onRemove,
}) => {
  const expiryStatus = getExpiryStatus(item.expiration_date, item.is_frozen);
  const location = storageLocationOf(item);

  return (
    <li className={`${styles.item} ${expiryStatus === 'expired' ? styles.expired : expiryStatus === 'soon' ? styles.expiringSoon : ''}`}>
      <div className={styles.itemMain}>
        <div className={styles.itemName}>
          <span className={styles.itemNameText}>{item.ingredient_name}</span>
          {item.is_staple && <span className={styles.staple}>Staple</span>}
          {location && <StorageBadge location={location} />}
        </div>
        <div className={styles.itemMeta}>
          <span>{item.quantity} {item.unit}</span>
          {item.lot_note && <span className={styles.lotNote}>{item.lot_note}</span>}
          {item.is_frozen ? (
            <span className={styles.frozenMeta}>
              {item.frozen_on ? `Frozen ${formatExpiry(item.frozen_on)}` : 'Frozen'}
            </span>
          ) : expiryEditValue !== null ? (
            <span className={styles.expiryInlineEdit}>
              <input
                type="date"
                value={expiryEditValue}
                onChange={(e) => onExpiryValueChange(e.target.value)}
                className={styles.expiryDateInput}
                autoFocus
              />
              <button className={styles.expiryConfirmBtn} onClick={onSaveExpiry} aria-label="Save date">
                <Icon name="check" size={14} strokeWidth={3} />
              </button>
              <button className={styles.expiryCancelBtn} onClick={onCancelExpiryEdit} aria-label="Cancel">
                <Icon name="x" size={14} />
              </button>
            </span>
          ) : item.expiration_date ? (
            <button
              className={`${styles.expiryDateBtn} ${expiryStatus === 'expired' ? styles.expiryBad : expiryStatus === 'soon' ? styles.expiryWarn : ''}`}
              onClick={() => { onStartExpiryEdit(); onExpiryValueChange(item.expiration_date!); }}
              title="Change expiry date"
            >
              {expiryStatus === 'expired' ? 'Expired ' : 'Exp. '}
              {formatExpiry(item.expiration_date)}
            </button>
          ) : (
            <button
              className={styles.setExpiryBtn}
              onClick={async () => {
                // Open the editor straight away; the suggested date fills in when it arrives.
                onStartExpiryEdit();
                onExpiryValueChange(await fetchSuggestedExpiry(item.ingredient_name, item.category));
              }}
            >
              + expiry
            </button>
          )}
          {isLowStock(item.quantity) && (
            <span className={styles.lowStockWrapper}>
              <button
                className={styles.lowStockIndicator}
                title="Running low. Tap for options"
                onClick={(e) => {
                  e.stopPropagation();
                  onToggleLowStockMenu();
                }}
              >
                Low
              </button>
              {lowStockMenuOpen && (
                <div className={styles.lowStockMenu} onClick={(e) => e.stopPropagation()}>
                  <button className={styles.lowStockMenuAction} onClick={onAddToGrocery}>
                    <Icon name="cart" size={14} /> Add to grocery list
                  </button>
                </div>
              )}
            </span>
          )}
        </div>
      </div>
      <div className={styles.itemActions}>
        <button onClick={onEdit} className={styles.iconAction} aria-label={`Edit ${item.ingredient_name}`}>
          <Icon name="edit" size={16} />
        </button>
        <button onClick={onRemove} className={`${styles.iconAction} ${styles.iconActionDanger}`} aria-label={`Remove ${item.ingredient_name}`}>
          <Icon name="trash" size={16} />
        </button>
      </div>
    </li>
  );
};

export default PantryItemRow;
