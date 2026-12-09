import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { addDays, isValid, startOfWeek } from 'date-fns';
import { useLocation } from 'react-router-dom';
import { groceryApi, recommendationsApi, plannerApi, calendarApi, storesApi, IngredientCombo, BudgetStatus, PriceEstimate, PriceEstimateItem } from '../../services/api';
import StorePrices from '../../components/StorePrices/StorePrices';
import PriceBookDialog from '../../components/StorePrices/PriceBookDialog';
import ReorderAislesDialog from './ReorderAislesDialog';
import { groupByAisle } from './aisleSort';
import { GroceryItem } from '../../types';
import { getWeekStartDate, getWeekEndDate, formatDate, parseDate } from '../../utils/dateUtils';
import Icon from '../../components/Icon/Icon';
import LogReceiptDialog from '../../components/LogReceipt/LogReceiptDialog';
import { flushPending, isNetworkError, pendingCount, queueCheck, withPending } from '../../utils/groceryQueue';
import {
  flushPendingAdds,
  isPendingItem,
  listPendingAdds,
  pendingAddCount,
  queueGroceryAdd,
  removePendingAdd,
} from '../../utils/offlineMutations';
import { useHouseholdSync } from '../../hooks/useHouseholdSync';
import styles from './GroceryList.module.css';

const UNITS = ['unit', 'cup', 'tablespoon', 'teaspoon', 'ounce', 'pound', 'gram', 'kilogram', 'liter', 'milliliter'];

// One line on the list per thing to buy. Two recipes that both want garlic
// ("garlic cloves, minced" and "3 garlic cloves") show as a single "Garlic"
// row; checking it off or removing it covers every line it stands for.
interface ListRow {
  key: string;
  name: string;
  /** The recipes' own lines, shown on hover. */
  detail: string;
  qty: string;
  items: GroceryItem[];
  is_purchased: boolean;
  /** Added with no signal and not on the server yet; can't be checked off until it is. */
  pending: boolean;
}

// A heading on the list and the rows under it (a category, or a store aisle).
interface ListSection {
  title: string;
  rows: ListRow[];
}

type GroupBy = 'category' | 'aisle';
const GROUP_BY_KEY = 'simmer.groceryGroupBy';
const readGroupBy = (): GroupBy => {
  try {
    return localStorage.getItem(GROUP_BY_KEY) === 'aisle' ? 'aisle' : 'category';
  } catch {
    return 'category';
  }
};

// How often an open list checks for changes made on another phone.
const REFRESH_MS = 15_000;

const roundQty = (n: number) => String(Math.round(n * 100) / 100);

// Same-unit amounts are added up; different units are listed ("1 cup + 2 tablespoon").
const combineQty = (items: GroceryItem[]) => {
  const byUnit = new Map<string, number>();
  for (const item of items) {
    const q = Number(item.quantity);
    // Imports sometimes leave quantity 0 (e.g. "salt and pepper to taste") — show nothing.
    if (!(q > 0)) continue;
    const unit = item.unit && item.unit !== 'unit' ? item.unit : '';
    byUnit.set(unit, (byUnit.get(unit) || 0) + q);
  }
  return Array.from(byUnit, ([unit, q]) => [roundQty(q), unit].filter(Boolean).join(' ')).join(' + ');
};

const groupByCategory = (items: GroceryItem[]) => {
  const byCategory: Record<string, Map<string, GroceryItem[]>> = {};
  for (const item of items) {
    const category = item.category || 'Other';
    // Case and a plural don't make a different item ("Carrot" / "carrots").
    const key = (item.display_name || item.ingredient_name).toLowerCase().replace(/oes$/, 'o').replace(/s$/, '');
    const rows = (byCategory[category] ??= new Map());
    rows.set(key, [...(rows.get(key) || []), item]);
  }
  const result: Record<string, ListRow[]> = {};
  for (const [category, rows] of Object.entries(byCategory)) {
    result[category] = Array.from(rows, ([key, group]) => {
      const name = group[0].display_name || group[0].ingredient_name;
      const lines = Array.from(new Set(group.map((i) => i.ingredient_name)));
      return {
        key: `${category}:${key}`,
        name,
        detail: lines.length === 1 && lines[0] === name ? '' : lines.join('\n'),
        qty: combineQty(group),
        items: group,
        is_purchased: group.every((i) => i.is_purchased),
        pending: group.some(isPendingItem),
      };
    });
  }
  return result;
};

const GroceryList: React.FC = () => {
  const location = useLocation();
  const requestedWeekStart = (location.state as { weekStartDate?: unknown } | null)?.weekStartDate;
  const [groceryItems, setGroceryItems] = useState<GroceryItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [ingredientCombos, setIngredientCombos] = useState<IngredientCombo[]>([]);
  const [loadingCombos, setLoadingCombos] = useState(false);
  const [notification, setNotification] = useState<{ type: 'success' | 'error'; message: string } | null>(null);
  const [budget, setBudget] = useState<BudgetStatus | null>(null);
  const [showReceipt, setShowReceipt] = useState(false);
  const [shoppingMode, setShoppingMode] = useState(false);
  const [weekDate, setWeekDate] = useState(() => {
    const requestedDate = typeof requestedWeekStart === 'string' ? parseDate(requestedWeekStart) : new Date();
    return startOfWeek(isValid(requestedDate) ? requestedDate : new Date(), { weekStartsOn: 0 });
  });
  const [plannedMealCount, setPlannedMealCount] = useState<number | null>(null);
  const [estimate, setEstimate] = useState<PriceEstimate | null>(null);
  const priceById = useMemo(() => {
    const map = new Map<number, PriceEstimateItem>();
    estimate?.items.forEach((i) => map.set(i.id, i));
    return map;
  }, [estimate]);
  const [groupBy, setGroupBy] = useState<GroupBy>(readGroupBy);
  const [showPriceBook, setShowPriceBook] = useState(false);
  const [showReorder, setShowReorder] = useState(false);
  // The household's saved walking order for the chosen store, and which store it's for.
  const [aisleOrder, setAisleOrder] = useState<{ store: string; order: string[] } | null>(null);
  const storeName = estimate?.store?.name ?? null;
  const weekStartDate = formatDate(weekDate);
  const weekEndDate = getWeekEndDate(weekDate);
  const currentWeekStartDate = getWeekStartDate();
  const [manualItem, setManualItem] = useState({ name: '', quantity: '1', unit: 'unit' });

  // Check-offs and adds saved on this phone that haven't reached the server,
  // and whether the last attempt to reach it failed.
  const [unsent, setUnsent] = useState(pendingCount);
  const [unsentAdds, setUnsentAdds] = useState(pendingAddCount);
  const [offline, setOffline] = useState(() => !navigator.onLine);
  // Bumped by every change made here. A refresh that started before one is
  // thrown away, so it can't briefly undo a tap with what the server had then.
  const editVersion = useRef(0);
  const touched = () => {
    editVersion.current++;
  };

  // `quiet` refreshes in the background, without the loading screen.
  const loadGroceryList = useCallback(async (quiet = false) => {
    const startedAt = editVersion.current;
    try {
      if (!quiet) setLoading(true);
      const response = await groceryApi.getList(weekStartDate);
      if (quiet && editVersion.current !== startedAt) return;
      // Items added with no signal stay on the list until the server has them.
      setGroceryItems([...withPending(response.data), ...listPendingAdds(weekStartDate)]);
    } catch (error) {
      if (!quiet) console.error('Error loading grocery list:', error);
    } finally {
      if (!quiet) setLoading(false);
    }
  }, [weekStartDate]);

  // Sends any saved adds and check-offs, then picks up what others changed.
  const sync = useCallback(async () => {
    const added = await flushPendingAdds(groceryApi.addManual);
    // Adds go first; if they couldn't reach the server, neither will check-offs.
    const checked = added.offline ? null : await flushPending(groceryApi.markPurchased);
    setUnsentAdds(pendingAddCount());
    setUnsent(pendingCount());
    setOffline(added.offline || !!checked?.offline || !navigator.onLine);
    const dropped = added.dropped > 0
      ? `${added.dropped === 1 ? 'An item' : `${added.dropped} items`} added offline couldn't be saved`
      : checked && checked.dropped > 0 ? 'Someone removed an item you checked off' : null;
    if (dropped) {
      setNotification({ type: 'error', message: dropped });
      setTimeout(() => setNotification(null), 4000);
    }
    // Stand-ins were just swapped for real items; a refresh that started
    // before that would briefly drop them.
    if (added.sent > 0) touched();
    await loadGroceryList(true);
  }, [loadGroceryList]);

  // Another phone in the household changed the list: show it now rather than
  // at the next poll.
  useHouseholdSync(['grocery'], () => {
    void loadGroceryList(true);
  });

  const loadPlannedMealCount = useCallback(async () => {
    setPlannedMealCount(null);
    try {
      const response = await calendarApi.getCombined({
        start_date: weekStartDate,
        end_date: weekEndDate,
      });
      setPlannedMealCount(response.data.filter((item) => item.type === 'meal').length);
    } catch (error) {
      console.error('Error loading planned meals:', error);
      setPlannedMealCount(null);
    }
  }, [weekStartDate, weekEndDate]);

  useEffect(() => {
    // Check-offs left on the phone from last time go as soon as the list is up.
    loadGroceryList().then(() => {
      if (pendingCount() > 0 || pendingAddCount() > 0) sync();
    });
    loadPlannedMealCount();
  }, [loadGroceryList, loadPlannedMealCount, sync]);

  // Keep the list current while it's open: when the app comes back to the
  // front, when the signal returns, and every so often while it's on screen.
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === 'visible') sync();
    };
    const onOffline = () => setOffline(true);
    const timer = window.setInterval(onVisible, REFRESH_MS);
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onVisible);
    window.addEventListener('online', onVisible);
    window.addEventListener('offline', onOffline);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onVisible);
      window.removeEventListener('online', onVisible);
      window.removeEventListener('offline', onOffline);
    };
  }, [sync]);

  useEffect(() => {
    loadIngredientCombos(false); // Only load cached combos
    loadBudget();
  }, []);

  // The saved aisle order only matters when grouping by aisle at a known store.
  useEffect(() => {
    if (groupBy !== 'aisle' || !storeName || aisleOrder?.store === storeName) return;
    let cancelled = false;
    storesApi.getAisleOrder(storeName)
      .then((r) => { if (!cancelled) setAisleOrder({ store: storeName, order: r.data.aisle_order }); })
      .catch(() => { if (!cancelled) setAisleOrder({ store: storeName, order: [] }); });
    return () => { cancelled = true; };
  }, [groupBy, storeName, aisleOrder?.store]);

  const changeGroupBy = (next: GroupBy) => {
    setGroupBy(next);
    try {
      localStorage.setItem(GROUP_BY_KEY, next);
    } catch {
      // Private mode: the choice just won't stick.
    }
  };

  const loadBudget = () => {
    plannerApi.status().then((r) => setBudget(r.data.budget)).catch(() => {});
  };

  const showNotification = (type: 'success' | 'error', message: string) => {
    setNotification({ type, message });
    setTimeout(() => setNotification(null), 4000);
  };

  const loadIngredientCombos = async (forceRefresh = false) => {
    try {
      setLoadingCombos(true);
      const response = await recommendationsApi.getIngredientCombos(forceRefresh);
      setIngredientCombos(response.data);
    } catch (error) {
      console.error('Error loading ingredient combos:', error);
    } finally {
      setLoadingCombos(false);
    }
  };

  const handleRefreshCombos = async () => {
    await loadIngredientCombos(true);
    showNotification('success', 'Ingredient ideas refreshed');
  };

  const handleAddComboToList = async (combo: IngredientCombo) => {
    try {
      for (const ingredient of combo.ingredients) {
        await groceryApi.addManual({
          ingredient_name: ingredient.name,
          quantity: 1,
          unit: 'unit',
          week_start_date: weekStartDate,
        });
      }
      showNotification('success', `Added ${combo.ingredients.length} items to your list`);
      await loadGroceryList();
    } catch (error) {
      console.error('Error adding combo to list:', error);
      showNotification('error', 'Failed to add ingredients to list');
    }
  };

  const handleGenerate = async () => {
    try {
      setGenerating(true);
      const response = await groceryApi.generate({
        week_start_date: weekStartDate,
        week_end_date: weekEndDate,
      });
      setGroceryItems(response.data);
      showNotification(
        'success',
        `Grocery list synced for ${plannedMealCount} planned meal${plannedMealCount === 1 ? '' : 's'}`
      );
    } catch (error) {
      console.error('Error generating grocery list:', error);
      showNotification('error', 'Failed to sync the list from your meal plan');
    } finally {
      setGenerating(false);
    }
  };

  // Saved on the phone first and shown right away, then sent; with no signal
  // it waits on the phone and goes when the connection is back.
  const handleTogglePurchased = (id: number, isPurchased: boolean) => {
    touched();
    queueCheck(id, isPurchased);
    setUnsent(pendingCount());
    setGroceryItems((items) => items.map((item) => (item.id === id ? { ...item, is_purchased: isPurchased } : item)));
    sync();
  };

  const offlineMessage = (error: unknown, fallback: string) =>
    isNetworkError(error) ? 'No signal. Removing items needs a connection.' : fallback;

  const handleAddManualItem = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!manualItem.name.trim()) return;

    const data = {
      ingredient_name: manualItem.name.trim(),
      quantity: parseFloat(manualItem.quantity) || 1,
      unit: manualItem.unit,
      week_start_date: weekStartDate,
    };
    try {
      const response = await groceryApi.addManual(data);
      touched();
      setGroceryItems((items) => [...items, response.data]);
      setManualItem({ name: '', quantity: '1', unit: 'unit' });
    } catch (error) {
      if (isNetworkError(error)) {
        // No signal: keep it on the phone, show it now, send it later.
        const placeholder = queueGroceryAdd(data);
        touched();
        setGroceryItems((items) => [...items, placeholder]);
        setUnsentAdds(pendingAddCount());
        setOffline(true);
        setManualItem({ name: '', quantity: '1', unit: 'unit' });
        return;
      }
      console.error('Error adding manual item:', error);
      showNotification('error', 'Failed to add item');
    }
  };

  const handleDeleteItem = async (id: number) => {
    if (isPendingItem({ id })) {
      // Never reached the server, so there's nothing to delete there.
      removePendingAdd(id);
      touched();
      setUnsentAdds(pendingAddCount());
      setGroceryItems((items) => items.filter((item) => item.id !== id));
      return;
    }
    try {
      await groceryApi.delete(id);
      touched();
      setGroceryItems((items) => items.filter((item) => item.id !== id));
    } catch (error) {
      console.error('Error deleting grocery item:', error);
      showNotification('error', offlineMessage(error, 'Failed to delete item'));
    }
  };

  // A row can stand for several list lines; update the ones that differ.
  const handleToggleRow = (row: ListRow) => {
    if (row.pending) return;
    const next = !row.is_purchased;
    row.items.filter((i) => i.is_purchased !== next).forEach((i) => handleTogglePurchased(i.id, next));
  };

  const handleDeleteRow = (row: ListRow) => {
    row.items.forEach((i) => handleDeleteItem(i.id));
  };

  const handleClearList = async () => {
    if (!window.confirm('Clear the whole grocery list?')) return;
    try {
      await groceryApi.clearList(weekStartDate);
      setGroceryItems([]);
    } catch (error) {
      console.error('Error clearing grocery list:', error);
      showNotification('error', 'Failed to clear grocery list');
    }
  };

  const purchasedCount = groceryItems.filter((item) => item.is_purchased).length;

  const handleAddToPantry = async () => {
    if (purchasedCount === 0) return;
    if (!window.confirm(`Add ${purchasedCount} checked item${purchasedCount === 1 ? '' : 's'} to your pantry?`)) return;

    try {
      const response = await groceryApi.addPurchasedToPantry(weekStartDate);
      showNotification('success', `Added ${response.data.count} items to your pantry`);
      await loadIngredientCombos(false);
    } catch (error) {
      console.error('Error adding items to pantry:', error);
      showNotification('error', 'Failed to add items to pantry');
    }
  };

  const groupedItems = useMemo(() => groupByCategory(groceryItems), [groceryItems]);

  // What the store estimate says about a row: the first line with a price, and
  // the first with an aisle (a merged row can stand for several list lines).
  const storeInfo = useCallback((row: ListRow) => {
    const estimates = row.items.map((i) => priceById.get(i.id));
    return {
      priced: estimates.find((p) => p?.price != null),
      aisle: estimates.find((p) => p?.aisle?.trim())?.aisle?.trim() ?? null,
    };
  }, [priceById]);

  const savedAisleOrder = useMemo(
    () => (aisleOrder && aisleOrder.store === storeName ? aisleOrder.order : []),
    [aisleOrder, storeName],
  );

  const sections = useMemo<ListSection[]>(() => {
    if (groupBy === 'category') {
      return Object.entries(groupedItems).map(([title, rows]) => ({ title, rows }));
    }
    const allRows = Object.values(groupedItems).flat();
    return groupByAisle(
      allRows,
      (row) => ({ aisle: storeInfo(row).aisle, category: row.items[0]?.category || 'Other' }),
      savedAisleOrder,
    ).map((g) => ({ title: g.aisle, rows: g.items }));
  }, [groupBy, groupedItems, storeInfo, savedAisleOrder]);

  // Whether the store placed anything at all; if not, "by aisle" is just categories.
  const anyAisleKnown = useMemo(() => Array.from(priceById.values()).some((p) => p.aisle?.trim()), [priceById]);

  const totalEstimatedCost = groceryItems.reduce(
    (sum, item) => sum + (item.estimated_price || 0) * (item.quantity || 1),
    0
  );

  const handleShareList = async () => {
    const lines: string[] = ['Grocery list'];
    for (const { title, rows: sectionRows } of sections) {
      lines.push('', `${title}:`);
      for (const row of sectionRows) {
        const check = row.is_purchased ? '✓' : '○';
        lines.push(`  ${check} ${[row.qty, row.name].filter(Boolean).join(' ')}`);
      }
    }
    const text = lines.join('\n');

    try {
      await navigator.clipboard.writeText(text);
      showNotification('success', 'List copied, ready to paste');
    } catch {
      const blob = new Blob([text], { type: 'text/plain' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'grocery-list.txt';
      a.click();
      URL.revokeObjectURL(url);
    }
  };

  if (loading) {
    return <div className={styles.loading}>Loading grocery list…</div>;
  }

  const waiting = [
    unsent > 0 && `${unsent} check-off${unsent === 1 ? '' : 's'}`,
    unsentAdds > 0 && `${unsentAdds} new item${unsentAdds === 1 ? '' : 's'}`,
  ].filter(Boolean);
  const waitingTotal = unsent + unsentAdds;
  const syncBanner = (waitingTotal > 0 || offline) && (
    <div className={styles.syncBanner} role="status">
      <Icon name="refresh" size={15} />
      {waitingTotal > 0
        ? `${waiting.join(' and ')} saved on this phone. ${waitingTotal === 1 ? 'It' : 'They'}'ll sync when you have signal.`
        : 'No connection. This is the last copy of the list this phone saw.'}
    </div>
  );
  const pendingBadge = <span className={styles.pendingBadge} title="Added with no signal. It'll sync when you have signal.">Pending sync</span>;

  const rows = Object.values(groupedItems).flat();
  const total = rows.length;
  const checkedRows = rows.filter((r) => r.is_purchased).length;
  const progress = total > 0 ? (checkedRows / total) * 100 : 0;

  if (shoppingMode) {
    const remaining = total - checkedRows;
    return (
      <div className={styles.shoppingOverlay}>
        <div className={styles.shoppingTopBar}>
          <div className={styles.shoppingTopRow}>
            <div>
              <div className={styles.shoppingTitle}>Shopping</div>
              <div className={styles.shoppingProgressLabel}>
                {remaining === 0 ? 'All done' : `${remaining} left of ${total}`}
              </div>
            </div>
            <button className="btn btn-primary" onClick={() => setShoppingMode(false)}>
              {remaining === 0 ? <><Icon name="check" size={16} strokeWidth={2.5} /> Done</> : 'Exit'}
            </button>
          </div>
          <div className={styles.progressBar}>
            <div className={styles.progressFill} style={{ width: `${progress}%` }} />
          </div>
          {syncBanner}
        </div>

        <div className={styles.shoppingList}>
          {sections.map(({ title, rows: sectionRows }) => {
            const sorted = [...sectionRows.filter((i) => !i.is_purchased), ...sectionRows.filter((i) => i.is_purchased)];
            return (
              <section key={title} className={styles.shoppingCategory}>
                <h2 className={styles.categoryTitle}>{title}</h2>
                {sorted.map((row) => (
                  <button
                    key={row.key}
                    className={`${styles.shoppingItem} ${row.is_purchased ? styles.checked : ''}`}
                    onClick={() => handleToggleRow(row)}
                    aria-pressed={row.is_purchased}
                    disabled={row.pending}
                    title={row.detail || undefined}
                  >
                    <span className={styles.checkCircle}>
                      {row.is_purchased && <Icon name="check" size={16} strokeWidth={3} />}
                    </span>
                    <span className={styles.shoppingItemName}>{row.name}</span>
                    {row.pending && pendingBadge}
                    {row.qty && <span className={styles.shoppingItemQty}>{row.qty}</span>}
                  </button>
                ))}
              </section>
            );
          })}
        </div>
      </div>
    );
  }

  return (
    <div className={styles.container}>
      {notification && (
        <div className={`${styles.notification} ${styles[notification.type]}`} role="status">
          {notification.message}
        </div>
      )}

      <header className={styles.pageHeader}>
        <div className={styles.titleBlock}>
          <h1>Grocery list</h1>
          <div className={styles.weekSwitcher} aria-label="Select grocery list week">
            <button
              type="button"
              className={styles.weekStep}
              onClick={() => setWeekDate((date) => addDays(date, -7))}
              aria-label="Previous week"
              title="Previous week"
            >
              <Icon name="chevronLeft" size={18} />
            </button>
            <strong className={styles.weekRange}>
              {formatDate(weekDate, 'MMM d')} – {formatDate(weekEndDate, 'MMM d')}
            </strong>
            <button
              type="button"
              className={styles.weekStep}
              onClick={() => setWeekDate((date) => addDays(date, 7))}
              aria-label="Next week"
              title="Next week"
            >
              <Icon name="chevronRight" size={18} />
            </button>
            {weekStartDate !== currentWeekStartDate && (
              <button
                type="button"
                className={`btn btn-ghost ${styles.thisWeekButton}`}
                onClick={() => setWeekDate(startOfWeek(new Date(), { weekStartsOn: 0 }))}
              >
                This week
              </button>
            )}
          </div>
          <p className={styles.subtitle}>
            {plannedMealCount === null
              ? 'Loading planned meals…'
              : `${plannedMealCount} planned meal${plannedMealCount === 1 ? '' : 's'}`}
            {total > 0 && <> · {total} grocery item{total === 1 ? '' : 's'}</>}
            {totalEstimatedCost > 0 && <> · about ${totalEstimatedCost.toFixed(2)}</>}
          </p>
          {budget && (
            <p className={`${styles.budgetLine} ${budget.remaining < 0 ? styles.budgetOver : ''}`}>
              ${Math.abs(budget.remaining).toFixed(0)} {budget.remaining < 0 ? 'over' : 'left'} of your ${budget.amount.toFixed(0)} budget
              <span> · through {formatDate(budget.end_date, 'MMM d')}</span>
            </p>
          )}
          <StorePrices
            weekStartDate={weekStartDate}
            listKey={groceryItems.map((i) => `${i.id}:${i.is_purchased ? 1 : 0}`).join(',')}
            budgetRemaining={budget ? budget.remaining : null}
            onEstimate={setEstimate}
          />
          <button type="button" className={styles.linkButton} onClick={() => setShowPriceBook(true)}>
            <Icon name="receipt" size={14} /> Price book
          </button>
        </div>
        <div className={styles.toolbar}>
          <button
            onClick={handleGenerate}
            className="btn btn-secondary"
            disabled={generating || plannedMealCount === null || plannedMealCount === 0}
            title={plannedMealCount === 0
              ? 'No meals are planned for this week'
              : 'Sync planned ingredients while keeping manual and checked items'}
          >
            <Icon name="calendar" size={17} />
            <span className={styles.toolLabel}>
              {generating ? 'Syncing…' : plannedMealCount === 0 ? 'No meals planned' : total === 0 ? 'Build from plan' : 'Sync from plan'}
            </span>
          </button>
          {total > 0 && (
            <>
              <button onClick={handleShareList} className="btn btn-secondary" title="Copy list as text">
                <Icon name="copy" size={17} />
                <span className={styles.toolLabel}>Copy</span>
              </button>
              <button onClick={() => setShoppingMode(true)} className="btn btn-primary">
                <Icon name="cart" size={17} /> Start shopping
              </button>
            </>
          )}
        </div>
      </header>

      {syncBanner}

      <form onSubmit={handleAddManualItem} className={styles.quickAdd}>
        <Icon name="plus" size={18} className={styles.quickAddIcon} />
        <input
          type="text"
          placeholder="Add an item…"
          value={manualItem.name}
          onChange={(e) => setManualItem({ ...manualItem, name: e.target.value })}
          className={styles.quickAddName}
          aria-label="Item name"
        />
        <input
          type="number"
          step="0.1"
          min="0"
          value={manualItem.quantity}
          onChange={(e) => setManualItem({ ...manualItem, quantity: e.target.value })}
          className={styles.quickAddQty}
          aria-label="Quantity"
        />
        <select
          value={manualItem.unit}
          onChange={(e) => setManualItem({ ...manualItem, unit: e.target.value })}
          className={styles.quickAddUnit}
          aria-label="Unit"
        >
          {UNITS.map((u) => <option key={u} value={u}>{u}</option>)}
        </select>
        <button type="submit" className={`btn btn-primary ${styles.quickAddButton}`} disabled={!manualItem.name.trim()}>
          Add
        </button>
      </form>

      {total > 0 && (
        <div className={styles.progressStrip}>
          <div className={styles.progressInfo}>
            <span className={styles.progressText}>
              <strong>{checkedRows}</strong> of {total} checked off
            </span>
            <div className={styles.progressBar}>
              <div className={styles.progressFill} style={{ width: `${progress}%` }} />
            </div>
          </div>
          <div className={styles.progressActions}>
            {purchasedCount > 0 && (
              <button onClick={handleAddToPantry} className={`btn btn-secondary ${styles.smallBtn}`}>
                <Icon name="pantry" size={15} /> Move {purchasedCount} to pantry
              </button>
            )}
            <button onClick={() => setShowReceipt(true)} className={`btn btn-ghost ${styles.smallBtn}`} title="Log what you paid at the store">
              <Icon name="receipt" size={15} /> Log receipt
            </button>
            <button onClick={handleClearList} className={`btn btn-ghost ${styles.smallBtn} ${styles.dangerGhost}`} title="Clear list">
              <Icon name="trash" size={15} />
              <span className={styles.toolLabel}>Clear</span>
            </button>
          </div>
        </div>
      )}

      {total === 0 ? (
        <div className={styles.empty}>
          <Icon name="cart" size={28} className={styles.emptyIcon} />
          <p>Your list is empty.</p>
          <p className={styles.emptyHint}>
            {plannedMealCount === 0
              ? 'No meals are planned for this week. Choose another week or add meals to your plan; the grocery list will be ready here.'
              : 'Build a list from this week’s planned meals, add items above, or add ingredients from a recipe page.'}
          </p>
        </div>
      ) : (
        <>
          <div className={styles.listToolbar}>
            <div className={styles.groupToggle} role="group" aria-label="Group list">
              <button
                type="button"
                className={`${styles.groupOption} ${groupBy === 'category' ? styles.groupOptionActive : ''}`}
                aria-pressed={groupBy === 'category'}
                onClick={() => changeGroupBy('category')}
              >
                By Category
              </button>
              <button
                type="button"
                className={`${styles.groupOption} ${groupBy === 'aisle' ? styles.groupOptionActive : ''}`}
                aria-pressed={groupBy === 'aisle'}
                onClick={() => changeGroupBy('aisle')}
              >
                By Aisle
              </button>
            </div>
            {groupBy === 'aisle' && storeName && sections.length > 1 && (
              <button type="button" className={`btn btn-ghost ${styles.smallBtn}`} onClick={() => setShowReorder(true)}>
                <Icon name="swap" size={15} /> Reorder aisles
              </button>
            )}
            {groupBy === 'aisle' && !anyAisleKnown && (
              <span className={styles.toolbarHint}>
                {storeName
                  ? `${storeName} didn't list aisles for these items, so they're grouped by category.`
                  : 'Pick a store above to see its aisles. Until then items are grouped by category.'}
              </span>
            )}
          </div>
          <div className={styles.categoriesGrid}>
            {sections.map(({ title, rows: sectionRows }) => (
              <section key={title} className={styles.categoryCard}>
                <h2 className={styles.categoryTitle}>
                  {title}
                  <span className={styles.categoryCount}>{sectionRows.length}</span>
                </h2>
                <ul className={styles.itemsList}>
                  {sectionRows.map((row) => {
                    // The store estimate counts each product once, so a merged row shows its first priced line.
                    const info = row.is_purchased ? null : storeInfo(row);
                    const store = info?.priced;
                    // Grouped by aisle, the heading already says where it is.
                    const aisle = groupBy === 'aisle' ? null : info?.aisle;
                    const fromReceipt = store?.source === 'receipt';
                    return (
                      <li key={row.key} className={`${styles.item} ${row.is_purchased ? styles.checked : ''}`}>
                        <button
                          className={styles.checkCircle}
                          onClick={() => handleToggleRow(row)}
                          aria-pressed={row.is_purchased}
                          aria-label={`${row.is_purchased ? 'Uncheck' : 'Check off'} ${row.name}`}
                          disabled={row.pending}
                        >
                          {row.is_purchased && <Icon name="check" size={14} strokeWidth={3} />}
                        </button>
                        <div className={styles.itemMain}>
                          <div className={styles.itemName} title={row.detail || undefined}>{row.name}</div>
                          {(row.qty || store?.price != null || aisle || row.pending) && (
                            <div className={styles.itemMeta}>
                              {row.qty && <span>{row.qty}</span>}
                              {row.pending && pendingBadge}
                              {store?.price != null && (fromReceipt ? (
                                <span
                                  className={styles.receiptPrice}
                                  title={`What you last paid${store.store_name ? ` at ${store.store_name}` : ''}, from your receipts`}
                                >
                                  ~${store.price.toFixed(2)}
                                  {store.store_name && <> · {store.store_name}</>}
                                </span>
                              ) : (
                                <span title={[store.product, store.size].filter(Boolean).join(' · ')}>
                                  ~${store.price.toFixed(2)}
                                  {store.regular_price != null && <span className={styles.sale}> sale</span>}
                                  {store.size && <span className={styles.packSize}> · {store.size}</span>}
                                </span>
                              ))}
                              {aisle && <span className={styles.aislePill}>{aisle}</span>}
                            </div>
                          )}
                        </div>
                        <button
                          onClick={() => handleDeleteRow(row)}
                          className={styles.iconAction}
                          aria-label={`Remove ${row.name}`}
                          title="Remove"
                        >
                          <Icon name="x" size={16} />
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </section>
            ))}
          </div>
        </>
      )}

      {showPriceBook && <PriceBookDialog onClose={() => setShowPriceBook(false)} />}

      {showReorder && storeName && (
        <ReorderAislesDialog
          storeName={storeName}
          aisles={sections.map((s) => s.title)}
          savedOrder={savedAisleOrder}
          onClose={() => setShowReorder(false)}
          onSaved={(order) => {
            setAisleOrder({ store: storeName, order });
            setShowReorder(false);
            showNotification('success', `Saved the aisle order for ${storeName}`);
          }}
        />
      )}

      {showReceipt && (
        <LogReceiptDialog
          onClose={() => setShowReceipt(false)}
          onSaved={(r) => {
            setShowReceipt(false);
            loadBudget();
            showNotification('success', `Logged $${r.total.toFixed(2)}`);
          }}
        />
      )}

      <section className={styles.ideas}>
        <div className={styles.ideasHeader}>
          <div>
            <h2>Buy a little, cook a lot</h2>
            <p className={styles.subtitle}>A few ingredients that unlock more recipes with what you already have.</p>
          </div>
          <button
            onClick={handleRefreshCombos}
            className="btn btn-ghost"
            disabled={loadingCombos}
            title="Get fresh ideas"
          >
            <Icon name="refresh" size={16} /> <span className={styles.toolLabel}>Refresh</span>
          </button>
        </div>
        {loadingCombos ? (
          <p className={styles.subtitle}>Finding ideas…</p>
        ) : ingredientCombos.length === 0 ? (
          <p className={styles.subtitle}>No ideas yet. Add more to your pantry and refresh.</p>
        ) : (
          <div className={styles.combosGrid}>
            {ingredientCombos.map((combo) => (
              <div key={combo.id} className={styles.comboCard}>
                <div className={styles.comboUnlock}>
                  Unlocks {combo.recipeCount} recipe{combo.recipeCount === 1 ? '' : 's'}
                </div>
                <div className={styles.comboIngredients}>
                  {combo.ingredients.map((ingredient, idx) => (
                    <span key={idx} className={styles.comboChip}>{ingredient.name}</span>
                  ))}
                </div>
                <p className={styles.comboRecipes}>
                  {combo.unlockedRecipes.map((r) => r.title).join(' · ')}
                </p>
                <button onClick={() => handleAddComboToList(combo)} className={styles.comboAdd}>
                  <Icon name="plus" size={14} strokeWidth={2.5} /> Add to list
                </button>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
};

export default GroceryList;
