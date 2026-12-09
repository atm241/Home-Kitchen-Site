import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { pantryApi } from '../../services/api';
import { LeftoverItem, LeftoverLocation } from '../../types';
import Icon from '../../components/Icon/Icon';
import StorageBadge, { STORAGE_LABEL } from '../../components/StorageBadge/StorageBadge';
import { daysUntil, formatExpiry } from './pantryUtils';
import styles from './Pantry.module.css';

const LEFTOVER_LOCATIONS: LeftoverLocation[] = ['fridge', 'freezer'];

const expiryLabel = (leftover: LeftoverItem): { text: string; tone: 'bad' | 'warn' | null } => {
  if (!leftover.expiration_date) return { text: `Cooked ${formatExpiry(leftover.cooked_on)}`, tone: null };
  const days = daysUntil(leftover.expiration_date);
  if (days < 0) return { text: 'Past its date', tone: 'bad' };
  if (days === 0) return { text: 'Eat today', tone: 'warn' };
  return { text: `${days} day${days === 1 ? '' : 's'} left`, tone: days <= 1 ? 'warn' : null };
};

interface Props {
  onError: (message: string) => void;
  /** Changing it loads the leftovers again (another phone changed them). */
  refreshKey?: number;
}

/**
 * Cooked food waiting to be eaten, in servings. With nothing saved it shrinks
 * to a single "Log leftovers" link so an empty pantry stays uncluttered.
 */
const LeftoversSection: React.FC<Props> = ({ onError, refreshKey = 0 }) => {
  const [leftovers, setLeftovers] = useState<LeftoverItem[]>([]);
  const [busyId, setBusyId] = useState<number | null>(null);
  const [adding, setAdding] = useState(false);
  const [draft, setDraft] = useState({ name: '', servings: '2', location: 'fridge' as LeftoverLocation });
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    pantryApi.getLeftovers()
      .then((response) => setLeftovers(response.data))
      .catch((error) => console.error('Error loading leftovers:', error));
  }, [refreshKey]);

  const runUpdate = async (leftover: LeftoverItem, change: Parameters<typeof pantryApi.updateLeftover>[1], failMessage: string) => {
    setBusyId(leftover.id);
    try {
      const { data } = await pantryApi.updateLeftover(leftover.id, change);
      setLeftovers((prev) =>
        'deleted' in data
          ? prev.filter((l) => l.id !== leftover.id)
          : prev.map((l) => (l.id === leftover.id ? data : l)),
      );
    } catch (error) {
      console.error('Error updating leftover:', error);
      onError(failMessage);
    } finally {
      setBusyId(null);
    }
  };

  const eatServing = (leftover: LeftoverItem) =>
    runUpdate(leftover, { servings_remaining: Math.max(0, leftover.servings_remaining - 1) }, 'Failed to update leftovers');

  const move = (leftover: LeftoverItem) =>
    runUpdate(
      leftover,
      { storage_location: leftover.storage_location === 'fridge' ? 'freezer' : 'fridge' },
      'Failed to move leftovers',
    );

  const remove = async (leftover: LeftoverItem) => {
    setBusyId(leftover.id);
    try {
      await pantryApi.deleteLeftover(leftover.id);
      setLeftovers((prev) => prev.filter((l) => l.id !== leftover.id));
    } catch (error) {
      console.error('Error removing leftover:', error);
      onError('Failed to remove leftovers');
    } finally {
      setBusyId(null);
    }
  };

  const servings = parseFloat(draft.servings);
  const draftValid = draft.name.trim() !== '' && Number.isFinite(servings) && servings > 0;

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!draftValid) return;
    setSaving(true);
    try {
      const { data } = await pantryApi.addLeftover({
        name: draft.name.trim(),
        servings_remaining: servings,
        storage_location: draft.location,
      });
      setLeftovers((prev) => [data, ...prev]);
      setDraft({ name: '', servings: '2', location: 'fridge' });
      setAdding(false);
    } catch (error) {
      console.error('Error adding leftovers:', error);
      onError('Failed to save leftovers');
    } finally {
      setSaving(false);
    }
  };

  const form = adding && (
    <form className={styles.leftoverForm} onSubmit={submit}>
      <input
        type="text"
        value={draft.name}
        onChange={(e) => setDraft({ ...draft, name: e.target.value })}
        placeholder="What's left? e.g., Chili"
        aria-label="Leftover name"
        className={styles.input}
        maxLength={120}
        autoFocus
        required
      />
      <input
        type="number"
        min="0.5"
        step="0.5"
        value={draft.servings}
        onChange={(e) => setDraft({ ...draft, servings: e.target.value })}
        aria-label="Servings"
        className={`${styles.input} ${styles.leftoverServingsInput}`}
        required
      />
      <div className={styles.locationOptions} role="radiogroup" aria-label="Stored in">
        {LEFTOVER_LOCATIONS.map((location) => (
          <label key={location} className={`${styles.locationOption} ${draft.location === location ? styles.locationOptionActive : ''}`}>
            <input
              type="radio"
              name="leftover_location"
              checked={draft.location === location}
              onChange={() => setDraft({ ...draft, location })}
            />
            {STORAGE_LABEL[location]}
          </label>
        ))}
      </div>
      <div className={styles.leftoverFormActions}>
        <button type="button" className="btn btn-ghost" onClick={() => setAdding(false)}>Cancel</button>
        <button type="submit" className="btn btn-primary" disabled={!draftValid || saving}>
          {saving ? 'Saving…' : 'Save'}
        </button>
      </div>
    </form>
  );

  if (leftovers.length === 0) {
    return form ? (
      <section className={styles.leftovers} aria-label="Leftovers">{form}</section>
    ) : (
      <div>
        <button className={styles.logLeftoversLink} onClick={() => setAdding(true)}>
          <Icon name="plus" size={14} strokeWidth={2.5} /> Log leftovers
        </button>
      </div>
    );
  }

  return (
    <section className={styles.leftovers} aria-labelledby="leftovers-title">
      <div className={styles.leftoversHead}>
        <h2 id="leftovers-title" className={styles.categoryTitle}>
          Leftovers
          <span className={styles.categoryCount}>{leftovers.length}</span>
        </h2>
        {!adding && (
          <button className={styles.logLeftoversLink} onClick={() => setAdding(true)}>
            <Icon name="plus" size={14} strokeWidth={2.5} /> Log leftovers
          </button>
        )}
      </div>
      {form}
      <ul className={styles.itemsList}>
        {leftovers.map((leftover) => {
          const expiry = expiryLabel(leftover);
          const busy = busyId === leftover.id;
          const other = leftover.storage_location === 'fridge' ? 'freezer' : 'fridge';
          return (
            <li key={leftover.id} className={`${styles.item} ${styles.leftoverRow}`}>
              <div className={styles.itemMain}>
                <div className={styles.itemName}>
                  {leftover.recipe_id ? (
                    <Link to={`/recipes/${leftover.recipe_id}`} className={`${styles.itemNameText} ${styles.leftoverLink}`}>
                      {leftover.name}
                    </Link>
                  ) : (
                    <span className={styles.itemNameText}>{leftover.name}</span>
                  )}
                  <StorageBadge location={leftover.storage_location} />
                </div>
                <div className={styles.itemMeta}>
                  <span>
                    {leftover.servings_remaining} serving{leftover.servings_remaining === 1 ? '' : 's'} left
                  </span>
                  <span className={expiry.tone === 'bad' ? styles.expiryBad : expiry.tone === 'warn' ? styles.expiryWarn : undefined}>
                    {expiry.text}
                  </span>
                </div>
              </div>
              <div className={styles.itemActions}>
                <button
                  className={styles.leftoverEat}
                  onClick={() => eatServing(leftover)}
                  disabled={busy}
                  aria-label={`Ate a serving of ${leftover.name}`}
                  title="Ate a serving"
                >
                  −1
                </button>
                <button
                  className={styles.leftoverMove}
                  onClick={() => move(leftover)}
                  disabled={busy}
                  aria-label={`Move ${leftover.name} to ${STORAGE_LABEL[other]}`}
                >
                  To {STORAGE_LABEL[other].toLowerCase()}
                </button>
                <button
                  onClick={() => remove(leftover)}
                  disabled={busy}
                  className={`${styles.iconAction} ${styles.iconActionDanger}`}
                  aria-label={`Remove ${leftover.name}`}
                >
                  <Icon name="trash" size={16} />
                </button>
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
};

export default LeftoversSection;
