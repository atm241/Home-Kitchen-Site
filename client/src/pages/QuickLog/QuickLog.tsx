import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { cookHistoryApi, errorMessage, pantryApi } from '../../services/api';
import { CookHistoryEntry, KitchenEvent, PantryItem } from '../../types';
import { useHouseholdSync } from '../../hooks/useHouseholdSync';
import Icon from '../../components/Icon/Icon';
import {
  Pick, RecentMeal, firstLots, formatAmount, mealName, onHand, pickLot, picksForRepeat, recentMeals, sortForPicking,
  stepFor, toDeductions,
} from './quickLogUtils';
import styles from './QuickLog.module.css';

const FOODS_SHOWN = 16;
const LOOKBACK_DAYS = 90;

/** "What did you eat?": logs a small meal without a recipe, by tapping what went into it. */
const QuickLog: React.FC = () => {
  const [pantry, setPantry] = useState<PantryItem[]>([]);
  const [used, setUsed] = useState<KitchenEvent[]>([]);
  const [history, setHistory] = useState<CookHistoryEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [pantryFailed, setPantryFailed] = useState(false);
  const [picks, setPicks] = useState<Pick[]>([]);
  const [query, setQuery] = useState('');
  const [showAll, setShowAll] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [logged, setLogged] = useState<{ id: number; message: string } | null>(null);
  const [undone, setUndone] = useState(false);

  const load = useCallback(async () => {
    // The food log and history only add shortcuts, so either may fail quietly.
    const [stock, events, cooks] = await Promise.allSettled([
      pantryApi.getAll(), pantryApi.events(LOOKBACK_DAYS, 'used'), cookHistoryApi.getAll(100),
    ]);
    if (stock.status === 'fulfilled') setPantry(stock.value.data);
    setPantryFailed(stock.status === 'rejected');
    if (events.status === 'fulfilled') setUsed(events.value.data);
    if (cooks.status === 'fulfilled') setHistory(cooks.value.data);
    setLoading(false);
  }, []);

  useEffect(() => { load(); }, [load]);
  useHouseholdSync(['pantry'], load);

  const lots = useMemo(() => sortForPicking(firstLots(pantry), used), [pantry, used]);
  const meals = useMemo(() => recentMeals(history, used), [history, used]);

  const typed = query.trim();
  const matches = lots.filter((lot) => lot.ingredient_name.toLowerCase().includes(typed.toLowerCase()));
  const shown = typed || showAll ? matches : matches.slice(0, FOODS_SHOWN);
  const isPicked = (name: string) => picks.some((p) => p.name.toLowerCase() === name.toLowerCase());
  const exact = lots.find((lot) => lot.ingredient_name.toLowerCase() === typed.toLowerCase());

  const add = (pick: Pick) => {
    setLogged(null);
    setUndone(false);
    setError(null);
    setPicks((prev) => (prev.some((p) => p.name.toLowerCase() === pick.name.toLowerCase()) ? prev : [...prev, pick]));
  };
  const remove = (name: string) => setPicks((prev) => prev.filter((p) => p.name !== name));
  const change = (name: string, to: Partial<Pick>) =>
    setPicks((prev) => prev.map((p) => (p.name === name ? { ...p, ...to } : p)));

  const addTyped = (e: React.FormEvent) => {
    e.preventDefault();
    if (!typed) return;
    add(exact ? pickLot(exact, used) : { name: typed, amount: null, usedUp: false });
    setQuery('');
  };

  const log = async (name: string, chosen: Pick[]) => {
    setBusy(true);
    setError(null);
    setUndone(false);
    const deductions = toDeductions(chosen);
    try {
      const { data } = await cookHistoryApi.log({ recipe_name: name, ...(deductions.length > 0 && { deductions }) });
      const taken = chosen
        .filter((p) => p.lot && (p.usedUp || p.amount))
        .map((p) => (p.usedUp ? `all the ${p.name}` : `${formatAmount(p.amount!, p.lot!.unit)} ${p.name}`));
      setLogged({
        id: data.id,
        message: `Logged ${name}. ${taken.length ? `Took out ${taken.join(', ')}.` : 'Your pantry is unchanged.'}`,
      });
      window.scrollTo?.(0, 0);
      return true;
    } catch (err) {
      setError(errorMessage(err, "Couldn't log that. Check your connection and try again."));
      return false;
    } finally {
      setBusy(false);
      load();
    }
  };

  const submit = async () => {
    if (await log(mealName(picks.map((p) => p.name)), picks)) setPicks([]);
  };
  const repeat = (meal: RecentMeal) => log(meal.name, picksForRepeat(meal, lots));

  const undo = async () => {
    if (!logged) return;
    setBusy(true);
    try {
      await cookHistoryApi.delete(logged.id, true);
      setLogged(null);
      setUndone(true);
      load();
    } catch (err) {
      setError(errorMessage(err, "Couldn't undo that. Try again."));
    } finally {
      setBusy(false);
    }
  };

  if (loading) return <div className={styles.loading}>Loading your kitchen…</div>;

  return (
    <div className={styles.page}>
      <header>
        <h1>What did you eat?</h1>
        <p className={styles.lead}>Tap what you had. No recipe needed.</p>
      </header>

      {logged && (
        <div className={styles.done} role="status">
          <Icon name="check" size={18} strokeWidth={3} />
          <span>{logged.message}</span>
          <button type="button" className={styles.undo} onClick={undo} disabled={busy}>Undo</button>
        </div>
      )}
      {undone && <div className={styles.done} role="status">Undone. Your pantry is back as it was.</div>}

      {meals.length > 0 && picks.length === 0 && (
        <section aria-labelledby="againTitle">
          <h2 id="againTitle" className={styles.heading}>Have it again</h2>
          <p className={styles.hint}>One tap logs it, with the amounts from last time.</p>
          <div className={styles.meals}>
            {meals.map((meal) => (
              <button key={meal.id} type="button" className={styles.meal} onClick={() => repeat(meal)} disabled={busy}>
                <Icon name="refresh" size={16} /> <span>{meal.name}</span>
              </button>
            ))}
          </div>
        </section>
      )}

      <section aria-labelledby="foodsTitle">
        <h2 id="foodsTitle" className={styles.heading}>From your kitchen</h2>
        {pantryFailed && (
          <p className={styles.hint}>Couldn't load your pantry. You can still log a meal by typing what you had.</p>
        )}
        <form className={styles.find} onSubmit={addTyped}>
          <input
            type="text"
            value={query}
            maxLength={100}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Find a food, or type anything"
            aria-label="Find or add a food"
            enterKeyHint="done"
          />
          {typed && !exact && <button type="submit" className="btn btn-secondary">Add “{typed}”</button>}
        </form>
        {!pantryFailed && lots.length === 0 && (
          <p className={styles.hint}>
            Your pantry is empty, so type what you had. <Link to="/pantry">Stock your pantry</Link> to pick from a list.
          </p>
        )}
        <div className={styles.foods}>
          {shown.map((lot) => {
            const picked = isPicked(lot.ingredient_name);
            return (
              <button
                key={lot.id}
                type="button"
                className={`${styles.food} ${picked ? styles.foodOn : ''}`}
                aria-pressed={picked}
                onClick={() => {
                  if (picked) remove(picks.find((p) => p.name.toLowerCase() === lot.ingredient_name.toLowerCase())!.name);
                  else add(pickLot(lot, used));
                  setQuery('');
                }}
              >
                {lot.ingredient_name}
              </button>
            );
          })}
          {shown.length < matches.length && (
            <button type="button" className={styles.more} onClick={() => setShowAll(true)}>
              Show all {matches.length}
            </button>
          )}
        </div>
      </section>

      <div className={`${styles.bar} ${picks.length ? styles.barOn : ''}`}>
        {picks.length > 0 && (
          <ul className={styles.picks}>
            {picks.map((pick) => {
              const { lot, amount, name } = pick;
              const step = stepFor(lot?.unit);
              const have = lot ? onHand(lot) : null;
              return (
                <li key={name} className={styles.pick}>
                  <span className={styles.pickName}>{name}</span>
                  {lot && amount !== null && !pick.usedUp && (
                    <span className={styles.stepper}>
                      <button
                        type="button"
                        aria-label={`Less ${name}`}
                        disabled={amount <= step}
                        onClick={() => change(name, { amount: Math.max(step, amount - step) })}
                      >−</button>
                      <span aria-live="polite">{formatAmount(amount, lot.unit)}</span>
                      <button
                        type="button"
                        aria-label={`More ${name}`}
                        disabled={amount >= have!}
                        onClick={() => change(name, { amount: Math.min(have!, amount + step) })}
                      >+</button>
                    </span>
                  )}
                  {lot ? (
                    <button
                      type="button"
                      className={`${styles.usedUp} ${pick.usedUp ? styles.usedUpOn : ''}`}
                      aria-pressed={pick.usedUp}
                      aria-label={`Used up all the ${name}`}
                      onClick={() => change(name, { usedUp: !pick.usedUp })}
                    >All of it</button>
                  ) : (
                    <span className={styles.notStocked}>Not in pantry</span>
                  )}
                  <button type="button" className={styles.removePick} aria-label={`Remove ${name}`} onClick={() => remove(name)}>
                    <Icon name="x" size={16} />
                  </button>
                </li>
              );
            })}
          </ul>
        )}
        {error && <p className={styles.error} role="alert">{error}</p>}
        <button type="button" className="btn btn-primary" disabled={busy || picks.length === 0} onClick={submit}>
          {busy ? 'Saving…' : 'Log it'}
        </button>
      </div>
    </div>
  );
};

export default QuickLog;
