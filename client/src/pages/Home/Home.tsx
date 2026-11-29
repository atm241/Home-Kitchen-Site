import React, { useState, useEffect, useCallback, useRef } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { addDays } from 'date-fns';
import { calendarApi, mealsApi, budgetApi, pantryApi, plannerApi, groceryApi, storesApi, MonthlyBudget, UseItUpResult, BudgetHistoryMonth, PlannerStatus, RecipePriceEstimate, ThawReminder } from '../../services/api';
import { CombinedCalendarItem } from '../../types';
import {
  getWeekDays,
  formatDate,
  getWeekStartDate,
  getWeekEndDate,
  isSameDayUtil,
  parseDate,
} from '../../utils/dateUtils';
import Icon from '../../components/Icon/Icon';
import ViewToggle from '../../components/ViewToggle/ViewToggle';
import LogReceiptDialog from '../../components/LogReceipt/LogReceiptDialog';
import styles from './Home.module.css';

const MEAL_ORDER: Record<string, number> = { breakfast: 0, lunch: 1, snack: 2, dinner: 3 };

const mealTone = (mealType?: string) => {
  switch (mealType?.toLowerCase()) {
    case 'breakfast': return styles.toneBreakfast;
    case 'lunch': return styles.toneLunch;
    case 'dinner': return styles.toneDinner;
    default: return styles.toneOther;
  }
};

const money = (n: number) => `$${n.toFixed(0)}`;

const thawQuantityLabel = (reminder: ThawReminder) => {
  if (reminder.quantity_to_thaw === null) return reminder.ingredient_name;
  const unit = reminder.unit || reminder.unit_on_hand || 'unit';
  if (['unit', 'count', 'each', 'piece', 'pieces', 'breast', 'breasts'].includes(unit.toLowerCase())) {
    return `${reminder.quantity_to_thaw} ${reminder.ingredient_name}`;
  }
  return `${reminder.quantity_to_thaw} ${unit} ${reminder.ingredient_name}`;
};

// Shown when this meal, together with earlier ones, needs more than is frozen.
const shortfallLabel = (reminder: ThawReminder) => {
  const onHand = [reminder.quantity_on_hand, reminder.unit_on_hand].filter((v) => v !== null && v !== '').join(' ');
  return ` · freezer has ${onHand} for all planned meals`;
};

const Home: React.FC = () => {
  const navigate = useNavigate();
  const location = useLocation();
  const planSaved = (location.state as { planSaved?: { created: number; grocery_added: number } } | null)?.planSaved;
  const [weekOffset, setWeekOffset] = useState(0);
  const [planner, setPlanner] = useState<PlannerStatus | null>(null);
  const [showReceipt, setShowReceipt] = useState(false);
  const [weekItems, setWeekItems] = useState<CombinedCalendarItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [clearing, setClearing] = useState(false);
  const [addingToGrocery, setAddingToGrocery] = useState(false);
  const [groceryError, setGroceryError] = useState<string | null>(null);
  const [sortByCost, setSortByCost] = useState(false);
  const [recipePrices, setRecipePrices] = useState<RecipePriceEstimate[]>([]);
  const [priceStore, setPriceStore] = useState<{ configured: boolean; name: string | null } | null>(null);
  const [loadingRecipePrices, setLoadingRecipePrices] = useState(false);
  const [recipePriceError, setRecipePriceError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [monthlyBudget, setMonthlyBudget] = useState<MonthlyBudget | null>(null);
  const [useItUp, setUseItUp] = useState<UseItUpResult | null>(null);
  const [budgetHistory, setBudgetHistory] = useState<BudgetHistoryMonth[]>([]);
  const [thawReminders, setThawReminders] = useState<ThawReminder[]>([]);
  const [thawReminderError, setThawReminderError] = useState(false);
  const [thawingIds, setThawingIds] = useState<Set<number>>(new Set());
  // Bumped when meals change on this page, so thaw reminders and prices refetch.
  const [refreshKey, setRefreshKey] = useState(0);
  // Only the newest week request may update the page, so paging quickly
  // can't let an older week's response land last.
  const weekRequest = useRef(0);

  const today = new Date();
  const anchor = addDays(today, weekOffset * 7);
  const weekDays = getWeekDays(anchor);
  const weekStartDate = getWeekStartDate(anchor);
  const weekEndDate = getWeekEndDate(anchor);
  const currentMonth = formatDate(today, 'yyyy-MM');
  const reminderStartDate = formatDate(today);
  const reminderEndDate = formatDate(addDays(today, 90));

  const loadWeek = useCallback(async () => {
    const request = ++weekRequest.current;
    try {
      setLoadError(null);
      const calResponse = await calendarApi.getCombined({ start_date: weekStartDate, end_date: weekEndDate });
      if (request === weekRequest.current) setWeekItems(calResponse.data);
    } catch (error) {
      if (request !== weekRequest.current) return;
      console.error('Error loading week data:', error);
      setLoadError("Couldn't load this week. Check your connection and try again.");
    } finally {
      if (request === weekRequest.current) setLoading(false);
    }
  }, [weekStartDate, weekEndDate]);

  useEffect(() => {
    loadWeek();
  }, [loadWeek]);

  useEffect(() => {
    let active = true;
    setLoadingRecipePrices(true);
    setRecipePrices([]);
    setPriceStore(null);
    setRecipePriceError(null);
    storesApi.recipeEstimates(weekStartDate)
      .then(({ data }) => {
        if (!active) return;
        setRecipePrices(data.items);
        setPriceStore({ configured: data.configured, name: data.store?.name ?? null });
      })
      .catch((error) => {
        if (!active) return;
        console.error('Error loading recipe price estimates:', error);
        setRecipePriceError("Couldn't load recipe price estimates.");
      })
      .finally(() => {
        if (active) setLoadingRecipePrices(false);
      });
    return () => { active = false; };
  }, [weekStartDate, refreshKey]);

  useEffect(() => {
    let active = true;
    pantryApi.getThawReminders(reminderStartDate, reminderEndDate)
      .then(({ data }) => {
        if (active) {
          setThawReminders(data);
          setThawReminderError(false);
        }
      })
      .catch((error) => {
        if (active) {
          console.error('Error loading thaw reminders:', error);
          setThawReminderError(true);
        }
      });
    return () => { active = false; };
  }, [reminderStartDate, reminderEndDate, refreshKey]);

  // Side cards only depend on today, so load them once.
  useEffect(() => {
    budgetApi.getMonthly(currentMonth).then((r) => setMonthlyBudget(r.data)).catch((e) => console.error('Error loading monthly budget:', e));
    pantryApi.useItUp(5).then((r) => setUseItUp(r.data)).catch((e) => console.error('Error loading use-it-up data:', e));
    budgetApi.getHistory(6).then((r) => setBudgetHistory(r.data)).catch((e) => console.error('Error loading budget history:', e));
    plannerApi.status().then((r) => setPlanner(r.data)).catch((e) => console.error('Error loading planner status:', e));
  }, [currentMonth]);

  const refreshSpend = () => {
    plannerApi.status().then((r) => setPlanner(r.data)).catch(() => {});
    budgetApi.getHistory(6).then((r) => setBudgetHistory(r.data)).catch(() => {});
    budgetApi.getMonthly(currentMonth).then((r) => setMonthlyBudget(r.data)).catch(() => {});
  };

  const getItemsForDay = (day: Date) =>
    weekItems
      .filter((item) => isSameDayUtil(item.date, day))
      .sort((a, b) => (MEAL_ORDER[a.meal_type?.toLowerCase() ?? ''] ?? 9) - (MEAL_ORDER[b.meal_type?.toLowerCase() ?? ''] ?? 9));

  const meals = weekItems.filter((i) => i.type === 'meal');
  const recipePriceByMealId = new Map(recipePrices.map((item) => [item.meal_id, item]));
  const thawByMealId = new Map<number, ThawReminder[]>();
  for (const reminder of thawReminders) {
    const mealReminders = thawByMealId.get(reminder.meal_id) ?? [];
    mealReminders.push(reminder);
    thawByMealId.set(reminder.meal_id, mealReminders);
  }
  const dueThawReminders = thawReminders.filter(
    (reminder) => reminder.thaw_date <= reminderStartDate && reminder.meal_date >= reminderStartDate
  );
  const weekCalories = meals.reduce((sum, item) => sum + (Number(item.calories) || 0), 0);
  const plannedDays = weekDays.filter((d) => getItemsForDay(d).length > 0).length;
  const displayDays = sortByCost
    ? [...meals]
      .sort((a, b) => {
        const aCost = recipePriceByMealId.get(a.id)?.estimated_cost;
        const bCost = recipePriceByMealId.get(b.id)?.estimated_cost;
        if (aCost === null || aCost === undefined) return bCost === null || bCost === undefined ? a.date.localeCompare(b.date) : 1;
        if (bCost === null || bCost === undefined) return -1;
        return aCost - bCost || a.date.localeCompare(b.date);
      })
      .map((item) => ({ key: `meal-${item.id}`, day: parseDate(item.date), items: [item] }))
    : weekDays.map((day) => ({ key: day.toISOString(), day, items: getItemsForDay(day) }));

  const handleAddMeal = (day: Date) => {
    navigate('/calendar', { state: { selectedDate: day.toISOString() } });
  };

  const handleDeleteMeal = async (item: CombinedCalendarItem) => {
    if (item.type !== 'meal') return;
    setWeekItems((items) => items.filter((i) => !(i.type === 'meal' && i.id === item.id)));
    try {
      await mealsApi.delete(item.id);
      setRefreshKey((k) => k + 1);
    } catch (error) {
      console.error('Error deleting meal:', error);
      loadWeek();
    }
  };

  const handleClearWeek = async () => {
    const range = `${formatDate(weekDays[0], 'MMM d')} – ${formatDate(weekDays[6], 'MMM d')}`;
    const ok = window.confirm(
      `Remove all ${meals.length} meal${meals.length === 1 ? '' : 's'} planned for ${range}? ` +
        "Your grocery list won't change. This can't be undone."
    );
    if (!ok) return;
    setClearing(true);
    try {
      await mealsApi.clearRange(weekStartDate, weekEndDate);
      setRefreshKey((k) => k + 1);
      await loadWeek();
    } catch (error) {
      console.error('Error clearing week:', error);
      setLoadError("Couldn't clear this week. Check your connection and try again.");
    } finally {
      setClearing(false);
    }
  };

  // Moving it to the fridge clears the frozen flag, which ends every reminder for it.
  const handleMarkThawed = async (reminder: ThawReminder) => {
    setThawingIds((ids) => new Set(ids).add(reminder.pantry_id));
    try {
      await pantryApi.thaw(reminder.pantry_id);
      setThawReminders((all) => all.filter((r) => r.pantry_id !== reminder.pantry_id));
      setThawReminderError(false);
    } catch (error) {
      console.error('Error marking item thawed:', error);
      setThawReminderError(true);
    } finally {
      setThawingIds((ids) => {
        const next = new Set(ids);
        next.delete(reminder.pantry_id);
        return next;
      });
    }
  };

  const handleShopForWeek = async () => {
    setAddingToGrocery(true);
    setGroceryError(null);
    try {
      await groceryApi.generate({
        week_start_date: weekStartDate,
        week_end_date: weekEndDate,
      });
      navigate('/grocery', { state: { weekStartDate } });
    } catch (error) {
      console.error('Error adding planned meals to grocery list:', error);
      setGroceryError("Couldn't add this week's ingredients to your grocery list. Try again.");
    } finally {
      setAddingToGrocery(false);
    }
  };

  if (loading) {
    return <div className={styles.loading}>Loading…</div>;
  }

  const dailyGoal = planner?.preferences.daily_calories || monthlyBudget?.calorie_budget || null;
  const weeklyCalorieGoal = dailyGoal ? dailyGoal * 7 : null;
  const caloriePct = weeklyCalorieGoal ? Math.min((weekCalories / weeklyCalorieGoal) * 100, 100) : null;
  const overCalories = weeklyCalorieGoal !== null && weekCalories > weeklyCalorieGoal;

  const weekLabel =
    weekOffset === 0 ? 'This week' : weekOffset === 1 ? 'Next week' : weekOffset === -1 ? 'Last week' : `Week of ${formatDate(weekDays[0], 'MMM d')}`;

  const budgetMax = Math.max(1, ...budgetHistory.map((r) => Math.max(r.actual_cost, r.budget_amount || r.estimated_cost)));
  const expiring = useItUp?.expiringItems ?? [];

  return (
    <div className={styles.container}>
      <header className={styles.pageHeader}>
        <div className={styles.titleBlock}>
          <h1>{weekLabel}</h1>
          <p className={styles.subtitle}>
            {formatDate(weekDays[0], 'MMM d')} – {formatDate(weekDays[6], 'MMM d')} · {meals.length} meal{meals.length === 1 ? '' : 's'} planned
            {plannedDays > 0 && <> across {plannedDays} day{plannedDays === 1 ? '' : 's'}</>}
            {meals.length > 0 && (
              <>
                {' · '}
                <button type="button" className={styles.clearLink} onClick={handleClearWeek} disabled={clearing}>
                  {clearing ? 'Clearing…' : 'Clear week'}
                </button>
              </>
            )}
          </p>
        </div>
        <div className={styles.toolbar}>
          <div className={styles.weekNav}>
            <button className={styles.navArrow} onClick={() => setWeekOffset((w) => w - 1)} aria-label="Previous week">
              <Icon name="chevronLeft" size={18} />
            </button>
            <button className={styles.todayBtn} onClick={() => setWeekOffset(0)} disabled={weekOffset === 0}>
              Today
            </button>
            <button className={styles.navArrow} onClick={() => setWeekOffset((w) => w + 1)} aria-label="Next week">
              <Icon name="chevronRight" size={18} />
            </button>
          </div>
          <ViewToggle current="week" />
          <label className={styles.sortControl}>
            <span>Sort</span>
            <select
              aria-label="Sort planned meals"
              value={sortByCost ? 'cost' : 'day'}
              onChange={(event) => setSortByCost(event.target.value === 'cost')}
            >
              <option value="day">By day</option>
              <option value="cost">Lowest cost</option>
            </select>
          </label>
          <Link to="/plan/auto" className="btn btn-primary">
            <Icon name="sparkle" size={17} /> <span className={styles.toolLabel}>Auto-plan</span>
          </Link>
        </div>
      </header>

      {planSaved && (
        <div className={styles.savedStrip} role="status">
          <Icon name="check" size={18} strokeWidth={2.5} />
          <span>
            Added {planSaved.created} meal{planSaved.created === 1 ? '' : 's'}
            {planSaved.grocery_added > 0 && <> and {planSaved.grocery_added} grocery item{planSaved.grocery_added === 1 ? '' : 's'}</>}.
          </span>
          {planSaved.grocery_added > 0 && <Link to="/grocery" className={styles.savedLink}>Open grocery list</Link>}
        </div>
      )}

      {thawReminderError && (
        <div className={styles.thawError} role="status">
          Couldn't update freezer reminders. Check your connection or open the pantry to review frozen items.
          {' '}<Link to="/pantry">Open pantry</Link>
        </div>
      )}
      {dueThawReminders.length > 0 && (
        <section className={styles.thawStrip} aria-label="Thaw reminders">
          <div className={styles.thawStripTitle}>
            <Icon name="clock" size={18} />
            <strong>Move from freezer to fridge</strong>
          </div>
          <ul>
            {dueThawReminders.slice(0, 5).map((reminder) => (
              <li key={`${reminder.meal_id}-${reminder.pantry_id}-${reminder.unit ?? ''}`}>
                <span>
                  {thawQuantityLabel(reminder)}
                  {' '}for <Link to={`/recipes/${reminder.recipe_id}`}>{reminder.recipe_name}</Link>
                  {' '}({formatDate(parseDate(reminder.meal_date), 'EEE, MMM d')})
                  {reminder.enough_in_freezer === false && (
                    <span className={styles.thawShortfall}>{shortfallLabel(reminder)}</span>
                  )}
                </span>
                <button
                  className={styles.thawButton}
                  onClick={() => handleMarkThawed(reminder)}
                  disabled={thawingIds.has(reminder.pantry_id)}
                >
                  {thawingIds.has(reminder.pantry_id) ? 'Saving…' : 'Mark thawed'}
                </button>
              </li>
            ))}
          </ul>
          {dueThawReminders.length > 5 && <Link to="/pantry">See all frozen items</Link>}
        </section>
      )}

      {planner && !planner.saved && !planSaved && (
        <section className={styles.onboard}>
          <div className={styles.onboardText}>
            <span className={styles.onboardBadge}><Icon name="sparkle" size={14} /> New</span>
            <h2>Let Simmer plan your meals</h2>
            <p>
              Set a budget, a calorie goal and any protein or fiber targets. Simmer fills a week, two weeks or a month
              from your cookbook, then sends the ingredients to your grocery list.
            </p>
          </div>
          <Link to="/plan/auto" className="btn btn-primary">Get started</Link>
        </section>
      )}

      {loadError && (
        <div className={styles.errorState}>
          <span>{loadError}</span>
          <button onClick={loadWeek} className="btn btn-secondary">Try again</button>
        </div>
      )}

      <div className={styles.layout}>
        <section className={styles.week} aria-label="Meals by day">
          {meals.length > 0 && (
            <div className={styles.costHint} role="status">
              {recipePriceError
                ? recipePriceError
                : loadingRecipePrices
                  ? 'Checking recipe prices…'
                  : priceStore?.name
                    ? `Approximate package prices from ${priceStore.name}; shared ingredients can appear in more than one recipe total.`
                    : priceStore?.configured
                      ? 'Choose a store on your grocery list to see recipe price estimates.'
                      : 'Store prices are not configured, so recipe costs are unavailable.'}
            </div>
          )}
          {displayDays.map(({ key, day, items }) => {
            const isToday = isSameDayUtil(day, today);
            const dayCalories = items.reduce((t, i) => t + (Number(i.calories) || 0), 0);

            return (
              <div key={key} className={`${styles.dayRow} ${isToday ? styles.today : ''}`}>
                <div className={styles.dayLabel}>
                  <span className={styles.dayName}>{formatDate(day, 'EEE')}</span>
                  <span className={styles.dayNum}>{formatDate(day, 'd')}</span>
                </div>

                <div className={styles.dayMeals}>
                  {items.length === 0 ? (
                    <button className={styles.emptyDay} onClick={() => handleAddMeal(day)}>
                      Nothing planned
                    </button>
                  ) : (
                    items.map((item) => (
                      <div key={`${item.type}-${item.id}`} className={`${styles.meal} ${mealTone(item.meal_type)}`}>
                        <div className={styles.mealText}>
                          <span className={styles.mealType}>{item.meal_type || 'Event'}</span>
                          {item.recipe_id ? (
                            <Link to={`/recipes/${item.recipe_id}`} className={styles.mealTitle}>{item.title}</Link>
                          ) : (
                            <span className={styles.mealTitle}>{item.title}</span>
                          )}
                          {(item.servings || item.calories) && (
                            <span className={styles.mealMeta}>
                              {[
                                item.servings ? `${item.servings} serving${item.servings > 1 ? 's' : ''}` : '',
                                item.calories ? `${item.calories} cal each` : '',
                              ].filter(Boolean).join(' · ')}
                            </span>
                          )}
                          {item.type === 'meal' && item.recipe_id && (
                            <span className={styles.mealCost}>
                              {(() => {
                                const estimate = recipePriceByMealId.get(item.id);
                                if (!estimate) return loadingRecipePrices ? 'Estimating cost…' : 'Cost unavailable';
                                if (estimate.estimated_cost === null) return `Cost unavailable · ${estimate.unpriced_ingredients} ingredients unpriced`;
                                const perServing = estimate.estimated_cost / estimate.recipe_servings;
                                return `~$${estimate.estimated_cost.toFixed(2)} per recipe · ~$${perServing.toFixed(2)} per serving${
                                  estimate.unpriced_ingredients ? ` · ${estimate.unpriced_ingredients} unpriced` : ''
                                }`;
                              })()}
                            </span>
                          )}
                          {item.type === 'meal' && thawByMealId.get(item.id)?.map((reminder) => (
                            <span key={`${reminder.pantry_id}-${reminder.unit ?? ''}`} className={styles.mealThaw}>
                              <Icon name="clock" size={13} />
                              {reminder.thaw_date <= reminderStartDate
                                ? 'Thaw now'
                                : `Thaw ${formatDate(parseDate(reminder.thaw_date), 'EEE, MMM d')}`}
                              {` · ${thawQuantityLabel(reminder)}`}
                              {reminder.enough_in_freezer === false && shortfallLabel(reminder)}
                            </span>
                          ))}
                        </div>
                        {item.type === 'meal' && (
                          <button
                            className={styles.mealRemove}
                            onClick={() => handleDeleteMeal(item)}
                            aria-label={`Remove ${item.title}`}
                            title="Remove"
                          >
                            <Icon name="x" size={14} />
                          </button>
                        )}
                      </div>
                    ))
                  )}
                </div>

                <div className={styles.dayEnd}>
                  {dayCalories > 0 && (
                    <span className={`${styles.dayCalories} ${dailyGoal && dayCalories > dailyGoal ? styles.over : ''}`}>
                      {dayCalories} cal
                    </span>
                  )}
                  <button className={styles.addMeal} onClick={() => handleAddMeal(day)} aria-label={`Add meal on ${formatDate(day, 'EEEE')}`} title="Add meal">
                    <Icon name="plus" size={16} strokeWidth={2.5} />
                  </button>
                </div>
              </div>
            );
          })}

          {meals.length > 0 && (
            <div className={styles.weekFooter}>
              <button type="button" className="btn btn-primary" onClick={handleShopForWeek} disabled={addingToGrocery}>
                <Icon name="cart" size={17} /> {addingToGrocery ? 'Adding to grocery list…' : 'Shop for this week'}
              </button>
              <Link to="/history" className="btn btn-ghost">
                <Icon name="clock" size={16} /> Cook history
              </Link>
            </div>
          )}
          {groceryError && <p className={styles.groceryError} role="alert">{groceryError}</p>}
        </section>

        <aside className={styles.side}>
          {planner?.budget && (() => {
            const b = planner.budget;
            const over = b.remaining < 0;
            const pct = Math.min(100, (b.spent / Math.max(1, b.amount)) * 100);
            return (
              <div className={styles.card}>
                <h2 className={styles.cardTitle}>Grocery budget</h2>
                <div className={styles.bigStat}>
                  ${Math.abs(b.remaining).toFixed(0)}
                  <span className={styles.bigStatOf}> {over ? 'over' : 'left'} of ${b.amount.toFixed(0)}</span>
                </div>
                <div className={styles.bar}>
                  <div className={`${styles.barFill} ${over ? styles.barOver : ''}`} style={{ width: `${pct}%` }} />
                </div>
                <p className={styles.cardHint}>
                  {formatDate(b.start_date, 'MMM d')} – {formatDate(b.end_date, 'MMM d')} · ${b.spent.toFixed(2)} spent from receipts
                </p>
                <button className={`btn btn-secondary ${styles.cardButton}`} onClick={() => setShowReceipt(true)}>
                  <Icon name="receipt" size={15} /> Log receipt
                </button>
              </div>
            );
          })()}

          {(weeklyCalorieGoal || weekCalories > 0) && (
            <div className={styles.card}>
              <h2 className={styles.cardTitle}>Calories</h2>
              <div className={styles.bigStat}>
                {weekCalories.toLocaleString()}
                {weeklyCalorieGoal && <span className={styles.bigStatOf}> / {weeklyCalorieGoal.toLocaleString()}</span>}
              </div>
              {caloriePct !== null && (
                <div className={styles.bar}>
                  <div className={`${styles.barFill} ${overCalories ? styles.barOver : ''}`} style={{ width: `${caloriePct}%` }} />
                </div>
              )}
              <p className={styles.cardHint}>
                {weeklyCalorieGoal
                  ? overCalories
                    ? `${(weekCalories - weeklyCalorieGoal).toLocaleString()} over this week's goal`
                    : `${(weeklyCalorieGoal - weekCalories).toLocaleString()} left this week`
                  : <>Set a daily goal with <Link to="/plan/auto">Auto-plan</Link>.</>}
              </p>
            </div>
          )}

          {expiring.length > 0 && (
            <div className={styles.card}>
              <h2 className={styles.cardTitle}>
                <Icon name="clock" size={15} /> Use soon
              </h2>
              <div className={styles.chips}>
                {expiring.slice(0, 6).map((item) => (
                  <span
                    key={item.id}
                    className={`${styles.chip} ${item.days_until_expiry < 0 ? styles.chipExpired : item.days_until_expiry <= 2 ? styles.chipUrgent : ''}`}
                  >
                    {item.ingredient_name}
                    <span className={styles.chipDays}>
                      {item.days_until_expiry < 0 ? 'expired' : item.days_until_expiry === 0 ? 'today' : `${item.days_until_expiry}d`}
                    </span>
                  </span>
                ))}
              </div>
              {useItUp && useItUp.recipes.length > 0 && (
                <ul className={styles.recipeLinks}>
                  {useItUp.recipes.slice(0, 3).map((recipe) => (
                    <li key={recipe.id}>
                      <Link to={`/recipes/${recipe.id}`}>{recipe.name}</Link>
                      <span className={styles.recipeLinkMeta}>uses {recipe.expiring_ingredient_count}</span>
                    </li>
                  ))}
                </ul>
              )}
              <Link to="/pantry" className={styles.cardLink}>Open pantry <Icon name="chevronRight" size={14} /></Link>
            </div>
          )}

          {budgetHistory.length > 0 && (
            <div className={styles.card}>
              <h2 className={styles.cardTitle}>Grocery spend</h2>
              <ul className={styles.budgetList}>
                {budgetHistory.map((row) => {
                  const reference = row.budget_amount > 0 ? row.budget_amount : row.estimated_cost;
                  const over = row.actual_cost > reference && reference > 0;
                  const monthLabel = new Date(`${row.month}-01T00:00:00`).toLocaleDateString(undefined, { month: 'short' });
                  return (
                    <li key={row.month} className={styles.budgetRow}>
                      <span className={styles.budgetMonth}>{monthLabel}</span>
                      <div className={styles.budgetBarTrack}>
                        <div
                          className={`${styles.budgetBarFill} ${over ? styles.barOver : ''}`}
                          style={{ width: `${(row.actual_cost / budgetMax) * 100}%` }}
                        />
                        {reference > 0 && (
                          <div className={styles.budgetMarker} style={{ left: `${(reference / budgetMax) * 100}%` }} title={`Budget ${money(reference)}`} />
                        )}
                      </div>
                      <span className={`${styles.budgetAmount} ${over ? styles.over : ''}`}>{money(row.actual_cost)}</span>
                    </li>
                  );
                })}
              </ul>
              <p className={styles.cardHint}>Bar is what you spent; the tick is your budget (or estimate).</p>
            </div>
          )}
        </aside>
      </div>

      {showReceipt && (
        <LogReceiptDialog
          onClose={() => setShowReceipt(false)}
          onSaved={() => { setShowReceipt(false); refreshSpend(); }}
        />
      )}
    </div>
  );
};

export default Home;
