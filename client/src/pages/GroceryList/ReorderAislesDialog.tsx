import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { errorMessage, storesApi } from '../../services/api';
import Icon from '../../components/Icon/Icon';
import { mergeAisleOrder, moveAisle } from './aisleSort';
import styles from './ReorderAislesDialog.module.css';

interface Props {
  storeName: string;
  /** The aisles on this week's list, in the order they show now. */
  aisles: string[];
  /** The order saved last time, including aisles not on this week's list. */
  savedOrder: string[];
  onClose: () => void;
  onSaved: (order: string[]) => void;
}

/**
 * Put this week's aisles in the order you walk the store. Up/Down buttons
 * rather than drag and drop, so it works the same with a thumb or a keyboard.
 */
const ReorderAislesDialog: React.FC<Props> = ({ storeName, aisles, savedOrder, onClose, onSaved }) => {
  const [order, setOrder] = useState(aisles);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // After a move, focus follows the aisle that moved so repeated presses keep moving it.
  const [focusTarget, setFocusTarget] = useState<{ aisle: string; dir: 'up' | 'down' } | null>(null);
  const buttons = useRef(new Map<string, HTMLButtonElement | null>());

  useLayoutEffect(() => {
    if (!focusTarget) return;
    const { aisle, dir } = focusTarget;
    const preferred = buttons.current.get(`${aisle}:${dir}`);
    const fallback = buttons.current.get(`${aisle}:${dir === 'up' ? 'down' : 'up'}`);
    (preferred && !preferred.disabled ? preferred : fallback)?.focus();
  }, [focusTarget, order]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);

  const move = (index: number, delta: -1 | 1) => {
    setOrder((prev) => moveAisle(prev, index, delta));
    setFocusTarget({ aisle: order[index], dir: delta < 0 ? 'up' : 'down' });
  };

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      const res = await storesApi.saveAisleOrder(storeName, mergeAisleOrder(order, savedOrder));
      onSaved(res.data.aisle_order);
    } catch (err) {
      setError(errorMessage(err, "Couldn't save the aisle order."));
      setSaving(false);
    }
  };

  return (
    <div className={styles.overlay} onClick={onClose}>
      <div
        className={styles.dialog}
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-labelledby="reorderAislesTitle"
      >
        <div className={styles.header}>
          <h2 id="reorderAislesTitle">Reorder aisles</h2>
          <button type="button" className={styles.close} onClick={onClose} aria-label="Close">
            <Icon name="x" size={18} />
          </button>
        </div>
        <p className={styles.hint}>The order you walk {storeName}. Your list and shopping mode follow it.</p>

        <ol className={styles.list}>
          {order.map((aisle, index) => (
            <li key={aisle} className={styles.row}>
              <span className={styles.position}>{index + 1}</span>
              <span className={styles.name}>{aisle}</span>
              <button
                type="button"
                ref={(el) => { buttons.current.set(`${aisle}:up`, el); }}
                className={styles.move}
                onClick={() => move(index, -1)}
                disabled={index === 0}
                aria-label={`Move ${aisle} up`}
              >
                ↑
              </button>
              <button
                type="button"
                ref={(el) => { buttons.current.set(`${aisle}:down`, el); }}
                className={styles.move}
                onClick={() => move(index, 1)}
                disabled={index === order.length - 1}
                aria-label={`Move ${aisle} down`}
              >
                ↓
              </button>
            </li>
          ))}
        </ol>

        {error && <p className={styles.error} role="alert">{error}</p>}

        <div className={styles.actions}>
          <button type="button" className="btn btn-ghost" onClick={onClose}>Cancel</button>
          <button type="button" className="btn btn-primary" onClick={save} disabled={saving}>
            {saving ? 'Saving…' : 'Save order'}
          </button>
        </div>
      </div>
    </div>
  );
};

export default ReorderAislesDialog;
