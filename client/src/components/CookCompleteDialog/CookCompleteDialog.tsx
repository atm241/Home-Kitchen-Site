import React, { useEffect, useState } from 'react';
import {
  cookHistoryApi,
  errorMessage,
  CookDeductionInput,
  CookLeftoverInput,
  DeductionPreviewItem,
} from '../../services/api';
import { LeftoverLocation } from '../../types';
import Icon from '../Icon/Icon';
import StorageBadge, { STORAGE_LABEL } from '../StorageBadge/StorageBadge';
import styles from './CookCompleteDialog.module.css';

interface Props {
  recipe: { id: number; name: string };
  servingsCooked: number;
  onClose: () => void;
  /** Called once the cook is logged, with a line to show the user. */
  /** cookId is the logged cook, for an Undo; changedPantry says whether the pantry or leftovers changed. */
  onLogged: (message: string, cookId: number, changedPantry: boolean) => void;
}

/** One matched pantry lot in the checklist, as the user has set it. */
interface Row {
  item: DeductionPreviewItem & { matched_lot: NonNullable<DeductionPreviewItem['matched_lot']> };
  include: boolean;
  /** Amount as typed, in the row's unit. */
  amount: string;
  usedAll: boolean;
}

const LEFTOVER_LOCATIONS: LeftoverLocation[] = ['fridge', 'freezer'];
const DEFAULT_LEFTOVER_SERVINGS = 2;

const round = (n: number) => Math.round(n * 100) / 100;

const toRows = (items: DeductionPreviewItem[]): Row[] =>
  items
    .filter((item): item is Row['item'] => item.matched_lot !== null)
    .map((item) => ({
      item,
      include: item.selected_by_default && !item.matched_lot.is_staple,
      amount: item.suggested_deduct != null ? String(round(item.suggested_deduct)) : '',
      usedAll: false,
    }));

/** What a checked row sends, or null when it has nothing usable to deduct. */
const toDeduction = (row: Row): CookDeductionInput | null => {
  if (!row.include) return null;
  const pantry_id = row.item.matched_lot.pantry_id;
  if (row.usedAll) return { pantry_id, remove_lot: true };
  const amount = parseFloat(row.amount);
  return Number.isFinite(amount) && amount > 0 ? { pantry_id, deduct_quantity: amount } : null;
};

/**
 * "Made it" sheet: logs a cook, taking what it used out of the pantry and
 * optionally saving leftovers, all in one request. If the pantry preview
 * can't load, logging still works; it just skips the deductions.
 */
const CookCompleteDialog: React.FC<Props> = ({ recipe, servingsCooked, onClose, onLogged }) => {
  const [rows, setRows] = useState<Row[] | null>(null);
  const [previewFailed, setPreviewFailed] = useState(false);
  const [saveLeftovers, setSaveLeftovers] = useState(false);
  const [leftoverServings, setLeftoverServings] = useState(DEFAULT_LEFTOVER_SERVINGS);
  const [leftoverLocation, setLeftoverLocation] = useState<LeftoverLocation>('fridge');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    cookHistoryApi.previewDeduction(recipe.id, servingsCooked)
      .then((response) => { if (!cancelled) setRows(toRows(response.data.items)); })
      .catch((err) => {
        console.error('Error loading pantry deduction preview:', err);
        if (!cancelled) { setRows([]); setPreviewFailed(true); }
      });
    return () => { cancelled = true; };
  }, [recipe.id, servingsCooked]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && !submitting) onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, submitting]);

  const updateRow = (index: number, change: Partial<Row>) =>
    setRows((prev) => prev && prev.map((row, i) => (i === index ? { ...row, ...change } : row)));

  const deductions = (rows || []).map(toDeduction).filter((d): d is CookDeductionInput => d !== null);

  const submit = async (withPantryChanges: boolean) => {
    setSubmitting(true);
    setError(null);
    const leftover: CookLeftoverInput | undefined =
      withPantryChanges && saveLeftovers ? { servings: leftoverServings, storage_location: leftoverLocation } : undefined;
    const sentDeductions = withPantryChanges && deductions.length > 0 ? deductions : undefined;
    try {
      const { data } = await cookHistoryApi.log({
        recipe_id: recipe.id,
        recipe_name: recipe.name,
        servings_cooked: servingsCooked,
        ...(sentDeductions && { deductions: sentDeductions }),
        ...(leftover && { leftover }),
      });
      const parts = ['Cook logged!'];
      if (sentDeductions) parts.push(`${sentDeductions.length} pantry item${sentDeductions.length === 1 ? '' : 's'} updated.`);
      if (leftover) parts.push(`${leftover.servings} serving${leftover.servings === 1 ? '' : 's'} saved as leftovers.`);
      onLogged(parts.join(' '), data.id, Boolean(sentDeductions || leftover));
    } catch (err) {
      setError(errorMessage(err, "Couldn't log this cook. Try again."));
      setSubmitting(false);
    }
  };

  return (
    <div className={styles.overlay} onClick={() => !submitting && onClose()}>
      <div
        className={styles.sheet}
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-labelledby="cookCompleteTitle"
      >
        <div className={styles.header}>
          <div>
            <h2 id="cookCompleteTitle">Nice, you made it!</h2>
            <p className={styles.subtitle}>
              {recipe.name} · {servingsCooked} serving{servingsCooked === 1 ? '' : 's'}
            </p>
          </div>
          <button type="button" className={styles.close} onClick={onClose} disabled={submitting} aria-label="Close">
            <Icon name="x" size={18} />
          </button>
        </div>

        <div className={styles.body}>
          {rows === null ? (
            <p className={styles.status}>Checking your pantry…</p>
          ) : previewFailed ? (
            <p className={styles.status} role="status">
              Couldn't check your pantry, so nothing will be taken out. You can still log the cook.
            </p>
          ) : rows.length === 0 ? (
            <p className={styles.status}>Nothing in your pantry matches this recipe.</p>
          ) : (
            <>
              <p className={styles.hint}>Take out what you used:</p>
              <ul className={styles.list}>
                {rows.map((row, index) => {
                  const lot = row.item.matched_lot;
                  const unit = row.item.deduct_unit || lot.unit || '';
                  const checkboxId = `deduct-${lot.pantry_id}`;
                  return (
                    <li key={lot.pantry_id} className={`${styles.row} ${row.include ? '' : styles.rowOff}`}>
                      <input
                        id={checkboxId}
                        type="checkbox"
                        className={styles.check}
                        checked={row.include}
                        onChange={(e) => updateRow(index, { include: e.target.checked })}
                      />
                      <div className={styles.rowInfo}>
                        <label htmlFor={checkboxId} className={styles.rowName}>
                          {row.item.ingredient_name}
                        </label>
                        <span className={styles.rowMeta}>
                          <StorageBadge location={lot.storage_location} />
                          {lot.quantity != null && (
                            <span>{round(lot.quantity)}{lot.unit ? ` ${lot.unit}` : ''} on hand</span>
                          )}
                          {lot.is_staple && <span>Staple</span>}
                          {!row.item.convertible && row.item.required_quantity != null && (
                            <span className={styles.unitNote}>
                              Recipe uses {round(row.item.required_quantity)}{row.item.required_unit ? ` ${row.item.required_unit}` : ''}
                            </span>
                          )}
                        </span>
                      </div>
                      <div className={styles.rowAmount}>
                        {row.usedAll ? (
                          <span className={styles.usedAllText}>All of it</span>
                        ) : (
                          <label className={styles.amountField}>
                            <input
                              type="number"
                              inputMode="decimal"
                              min="0"
                              step="any"
                              value={row.amount}
                              placeholder="0"
                              disabled={!row.include}
                              onChange={(e) => updateRow(index, { amount: e.target.value })}
                              aria-label={`Amount of ${row.item.ingredient_name} used`}
                            />
                            {unit && <span>{unit}</span>}
                          </label>
                        )}
                        <button
                          type="button"
                          className={`${styles.usedAll} ${row.usedAll ? styles.usedAllOn : ''}`}
                          aria-pressed={row.usedAll}
                          disabled={!row.include}
                          onClick={() => updateRow(index, { usedAll: !row.usedAll })}
                          aria-label={`Used all of ${row.item.ingredient_name}`}
                        >
                          Used it all
                        </button>
                      </div>
                    </li>
                  );
                })}
              </ul>
            </>
          )}

          <div className={styles.leftovers}>
            <label className={styles.switch}>
              <input
                type="checkbox"
                checked={saveLeftovers}
                onChange={(e) => setSaveLeftovers(e.target.checked)}
              />
              <span>Save leftovers?</span>
            </label>
            {saveLeftovers && (
              <div className={styles.leftoverControls}>
                <div className={styles.stepper}>
                  <button
                    type="button"
                    onClick={() => setLeftoverServings((n) => Math.max(1, n - 1))}
                    disabled={leftoverServings <= 1}
                    aria-label="Fewer leftover servings"
                  >
                    −
                  </button>
                  <span aria-live="polite">
                    {leftoverServings} serving{leftoverServings === 1 ? '' : 's'}
                  </span>
                  <button
                    type="button"
                    onClick={() => setLeftoverServings((n) => n + 1)}
                    aria-label="More leftover servings"
                  >
                    +
                  </button>
                </div>
                <div className={styles.segmented} role="radiogroup" aria-label="Leftovers go in">
                  {LEFTOVER_LOCATIONS.map((location) => (
                    <label key={location} className={leftoverLocation === location ? styles.segmentOn : undefined}>
                      <input
                        type="radio"
                        name="cook-leftover-location"
                        checked={leftoverLocation === location}
                        onChange={() => setLeftoverLocation(location)}
                      />
                      {STORAGE_LABEL[location]}
                    </label>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>

        {error && <p className={styles.error} role="alert">{error}</p>}

        <div className={styles.actions}>
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => submit(true)}
            disabled={submitting || rows === null}
          >
            {submitting ? 'Logging…' : 'Confirm & Log Cook'}
          </button>
          <button
            type="button"
            className={styles.bypass}
            onClick={() => submit(false)}
            disabled={submitting}
          >
            Log without pantry changes
          </button>
        </div>
      </div>
    </div>
  );
};

export default CookCompleteDialog;
