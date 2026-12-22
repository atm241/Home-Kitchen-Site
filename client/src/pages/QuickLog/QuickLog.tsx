import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { cookHistoryApi, errorMessage, pantryApi } from '../../services/api';
import { CookHistoryEntry, KitchenEvent, PantryItem } from '../../types';
import { useHouseholdSync } from '../../hooks/useHouseholdSync';
import Icon from '../../components/Icon/Icon';
import {
  Pick, RecentMeal, amountLabel, describeTaken, groupFoods, mealName, nextAmount, pickFood, picksForRepeat, recentMeals,
  sortForPicking, toDeductions,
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
    return events.status === 'fulfilled' ? events.value.data : null;
  }, []);

  useEffect(() => { load(); }, [load]);
  useHouseholdSync(['pantry'], load);

  const foods = useMemo(() => sortForPicking(groupFoods(pantry), used), [pantry, used]);
  const meals = useMemo(() => recentMeals(history, used), [history, used]);

  const typed = query.trim();
  const matches = foods.filter((food) => food.name.toLowerCase().includes(typed.toLowerCase()));
  const shown = typed || showAll ? matches : matches.slice(0, FOODS_SHOWN);
  const isPicked = (name: string) => picks.some((p) => p.name.toLowerCase() === name.toLowerCase());
  const exact = foods.find((food) => food.name.toLowerCase() === typed.toLowerCase());

  const add = (pick: Pick) => {
    setUndone(false);
    setError(null);
    setPicks((prev) => (prev.some((p) => p.name.toLowerCase() === pick.name.toLowerCase()) ? prev : [...prev, pick]));
  };
  const remove = (name: string) => setPicks((prev) => prev.filter((p) => p.name !== name));
  const change = (name: string, to: Partial<Pick>) =>
    setPicks((prev) => prev.map((p) => (p.name === name ? { ...p, ...to } : p)));

  const addTyped = () => {
    if (!typed) return;
    add(exact ? pickFood(exact, used) : { name: typed, amount: null, usedUp: false });
    setQuery('');
  };
  // The keyboard's Done: "bac" means the bacon on hand. If several foods
  // match, they're listed below to choose from.
  const onEnter = (e: React.FormEvent) => {
    e.preventDefault();
    if (exact || matches.length === 0) addTyped();
    else if (matches.length === 1) {
      add(pickFood(matches[0], used));
      setQuery('');
    }
  };

  const log = async (name: string, chosen: Pick[]) => {
    setBusy(true);
    setError(null);
    setLogged(null);
    setUndone(false);
    const deductions = toDeductions(chosen, foods);
    try {
      const { data } = await cookHistoryApi.log({ recipe_name: name, ...(deductions.length > 0 && { deductions }) });
      // Someone else may have finished something first, so say what the food
      // log recorded, not what was asked for.
      const events = await load();
      const taken = events && describeTaken(data.id, events);
      const result = taken ? ` Took out ${taken}.` : events ? ' Nothing came out of your pantry.' : '';
      setLogged({ id: data.id, message: `Logged ${name}.${result}` });
      return true;
    } catch (err) {
      setError(errorMessage(err, "Couldn't log that. Check your connection and try again."));
      return false;
    } finally {
      setBusy(false);
      window.scrollTo?.(0, 0);
    }
  };

  const submit = async () => {
    if (await log(mealName(picks.map((p) => p.name)), picks)) setPicks([]);
  };
  const repeat = (meal: RecentMeal) => log(meal.name, picksForRepeat(meal, foods));

  const undo = async () => {
    if (!logged) return;
    setBusy(true);
    setError(null);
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

      {error && <p className={styles.error} role="alert">{error}</p>}

      {meals.length > 0 && (
        <section aria-labelledby="againTitle">
          <h2 id="againTitle" className={styles.heading}>Have it again</h2>
          <p className={styles.hint}>One tap logs it, with your usual amounts.</p>
          <div className={styles.meals}>
            {meals.map((meal) => (
              <button key={meal.id} type="button" className={styles.meal} onClick={() => repeat(meal)} disabled={busy || picks.length > 0}>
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
        <form className={styles.find} onSubmit={onEnter}>
          <input
            type="text"
            value={query}
            maxLength={100}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Find a food, or type anything"
            aria-label="Find or add a food"
            enterKeyHint="done"
          />
          {typed && !exact && <button type="button" className="btn btn-secondary" onClick={addTyped}>Add “{typed}”</button>}
        </form>
        {!pantryFailed && foods.length === 0 && (
          <p className={styles.hint}>
            Your pantry is empty, so type what you had. <Link to="/pantry">Stock your pantry</Link> to pick from a list.
          </p>
        )}
        <div className={styles.foods}>
          {shown.map((food) => {
            const picked = isPicked(food.name);
            return (
              <button
                key={food.id}
                type="button"
                className={`${styles.food} ${picked ? styles.foodOn : ''}`}
                aria-pressed={picked}
                onClick={() => {
                  if (picked) remove(picks.find((p) => p.name.toLowerCase() === food.name.toLowerCase())!.name);
                  else add(pickFood(food, used));
                  setQuery('');
                }}
              >
                {food.name}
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
            {/* Newest first, so the food just tapped is in view. */}
            {[...picks].reverse().map((pick) => {
              const { amount, name } = pick;
              const food = foods.find((f) => f.id === pick.foodId);
              const adjustable = food && food.total !== null && amount !== null;
              return (
                <li key={name} className={styles.pick}>
                  <span className={styles.pickName}>{name}</span>
                  {adjustable && !pick.usedUp && (
                    <span className={styles.stepper}>
                      <button
                        type="button"
                        aria-label={nextAmount(food, amount, -1) === 0 ? `Remove ${name}` : `Less ${name}`}
                        onClick={() => {
                          const less = nextAmount(food, amount, -1);
                          if (less === 0) remove(name);
                          else change(name, { amount: less });
                        }}
                      >−</button>
                      <span aria-live="polite">{amountLabel(food, amount)}</span>
                      <button
                        type="button"
                        aria-label={`More ${name}`}
                        disabled={amount >= food.total!}
                        onClick={() => change(name, { amount: nextAmount(food, amount, 1) })}
                      >+</button>
                    </span>
                  )}
                  {food ? (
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
                  {(!adjustable || pick.usedUp) && (
                    <button type="button" className={styles.removePick} aria-label={`Remove ${name}`} onClick={() => remove(name)}>
                      <Icon name="x" size={16} />
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
        )}
        <button type="button" className="btn btn-primary" disabled={busy || picks.length === 0} onClick={submit}>
          {busy ? 'Saving…' : 'Log it'}
        </button>
      </div>
    </div>
  );
};

export default QuickLog;
