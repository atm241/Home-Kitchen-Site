import React, { useState, useEffect, useMemo, useRef, lazy, Suspense } from 'react';
import { Link } from 'react-router-dom';
import { pantryApi, ingredientsApi, groceryApi, UseItUpResult } from '../../services/api';
import { PantryItem, Ingredient, StorageLocation } from '../../types';
import { getWeekStartDate } from '../../utils/dateUtils';
import { useHouseholdSync } from '../../hooks/useHouseholdSync';
import Icon from '../../components/Icon/Icon';
import { STORAGE_LABEL } from '../../components/StorageBadge/StorageBadge';
import { EMPTY_DRAFT, STORAGE_LOCATIONS, draftFromBarcode, isLowStock, storageLocationOf } from './pantryUtils';
import { PantryAddForm, PantryEditModal } from './PantryItemFormModal';
import PantryItemRow from './PantryItemRow';
import ReceiptScanModal from './ReceiptScanModal';
import UseItUpSection from './UseItUpSection';
import LeftoversSection from './LeftoversSection';
import PantryRecommendations from './PantryRecommendations';
import styles from './Pantry.module.css';

// The barcode library is most of the app's size and only needed when
// scanning, so it loads on first use instead of with every page.
const BarcodeScanner = lazy(() => import('../../components/BarcodeScanner/BarcodeScanner'));

const UNDO_WINDOW_MS = 6000;

const Pantry: React.FC = () => {
  const [pantryItems, setPantryItems] = useState<PantryItem[]>([]);
  const [ingredients, setIngredients] = useState<Ingredient[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [showAddForm, setShowAddForm] = useState(false);
  const [addDraft, setAddDraft] = useState(EMPTY_DRAFT);
  const [editingItem, setEditingItem] = useState<PantryItem | null>(null);
  const [locationFilter, setLocationFilter] = useState<StorageLocation | null>(null);
  const [itemQuery, setItemQuery] = useState('');
  const [activeCategory, setActiveCategory] = useState<string | null>(null);
  const [lowStockMenuId, setLowStockMenuId] = useState<number | null>(null);
  const [notification, setNotification] = useState<{ type: 'success' | 'error'; message: string } | null>(null);
  const [useItUp, setUseItUp] = useState<UseItUpResult | null>(null);
  const [editingExpiryId, setEditingExpiryId] = useState<number | null>(null);
  const [editingExpiryValue, setEditingExpiryValue] = useState('');
  const [showReceiptModal, setShowReceiptModal] = useState(false);
  const [showBarcodeScanner, setShowBarcodeScanner] = useState(false);
  const [lookingUpBarcode, setLookingUpBarcode] = useState(false);
  const [pendingRemovals, setPendingRemovals] = useState<{ id: number; name: string }[]>([]);
  // Items logged as thrown away in the last 30 days, from the food log.
  const [tossedRecently, setTossedRecently] = useState(0);
  // Timers live in refs so undo can cancel them outside a state updater, and
  // so they can be cleared if the page unmounts.
  const removalTimers = useRef(new Map<number, { item: PantryItem; timeoutId: ReturnType<typeof setTimeout> }>());
  const notificationTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Bumped to make the leftovers section load again.
  const [leftoversVersion, setLeftoversVersion] = useState(0);

  useEffect(() => {
    loadPantry();
    loadIngredients();
    loadUseItUp();
    loadTossedRecently();
  }, []);

  // Leaving the page commits any removals still waiting on Undo, rather than
  // dropping them silently, and stops the notification timer.
  useEffect(() => {
    const timers = removalTimers.current;
    return () => {
      if (notificationTimer.current) clearTimeout(notificationTimer.current);
      for (const [id, { timeoutId }] of timers) {
        clearTimeout(timeoutId);
        pantryApi.remove(id).catch((error) => console.error('Error removing item:', error));
      }
      timers.clear();
    };
  }, []);

  // Close the low-stock dropdown on any outside click/tap
  useEffect(() => {
    if (lowStockMenuId === null) return;
    const close = () => setLowStockMenuId(null);
    document.addEventListener('click', close);
    return () => document.removeEventListener('click', close);
  }, [lowStockMenuId]);

  const loadUseItUp = async () => {
    try {
      const response = await pantryApi.useItUp(5);
      setUseItUp(response.data);
    } catch (error) {
      console.error('Error loading use-it-up data:', error);
    }
  };

  const loadTossedRecently = async () => {
    try {
      const response = await pantryApi.events(30, 'tossed');
      setTossedRecently(response.data.length);
    } catch {
      // Only a summary line; the page works without it.
    }
  };

  const showNotification = (type: 'success' | 'error', message: string) => {
    setNotification({ type, message });
    if (notificationTimer.current) clearTimeout(notificationTimer.current);
    notificationTimer.current = setTimeout(() => setNotification(null), 4000);
  };
  const showError = (message: string) => showNotification('error', message);

  const loadPantry = async () => {
    try {
      const response = await pantryApi.getAll();
      // Items waiting out their Undo window stay hidden through a refresh.
      setPantryItems(response.data.filter((p) => !removalTimers.current.has(p.id)));
      setLoadError(false);
    } catch (error) {
      console.error('Error loading pantry:', error);
      setLoadError(true);
    } finally {
      setLoading(false);
    }
  };

  // Someone else in the household changed the pantry or leftovers.
  useHouseholdSync(['pantry', 'leftovers'], (topic) => {
    if (topic === 'leftovers') {
      setLeftoversVersion((v) => v + 1);
      return;
    }
    loadPantry();
    loadUseItUp();
  });

  const loadIngredients = async () => {
    try {
      const response = await ingredientsApi.getAll();
      setIngredients(response.data);
    } catch (error) {
      console.error('Error loading ingredients:', error);
    }
  };

  const handleRemoveItem = (item: PantryItem) => {
    setPantryItems(prev => prev.filter(p => p.id !== item.id));

    const timeoutId = setTimeout(async () => {
      removalTimers.current.delete(item.id);
      try {
        await pantryApi.remove(item.id);
      } catch (error) {
        console.error('Error removing item:', error);
        showNotification('error', 'Failed to remove item');
        loadPantry();
      } finally {
        setPendingRemovals(prev => prev.filter(p => p.id !== item.id));
      }
    }, UNDO_WINDOW_MS);

    removalTimers.current.set(item.id, { item, timeoutId });
    setPendingRemovals(prev => [...prev, { id: item.id, name: item.ingredient_name }]);
  };

  const handleUndoRemove = (id: number) => {
    const entry = removalTimers.current.get(id);
    setPendingRemovals(prev => prev.filter(p => p.id !== id));
    // Too late: the delete already went out, so there's nothing to restore.
    if (!entry) return;
    clearTimeout(entry.timeoutId);
    removalTimers.current.delete(id);
    setPantryItems(prev =>
      [...prev, entry.item].sort((a, b) => a.ingredient_name.localeCompare(b.ingredient_name))
    );
  };

  const addToGroceryList = (item: PantryItem) =>
    groceryApi.addManual({
      ingredient_name: item.ingredient_name,
      quantity: 5, // Default to 5 units
      unit: item.unit || 'unit',
      week_start_date: getWeekStartDate(),
    });

  // From the "removed" toast: the item went in the bin rather than being used
  // up, so it's recorded as waste instead of just deleted.
  const handleTossRemoved = async (id: number) => {
    const entry = removalTimers.current.get(id);
    setPendingRemovals(prev => prev.filter(p => p.id !== id));
    // Too late: the plain delete already went out.
    if (!entry) return;
    clearTimeout(entry.timeoutId);
    removalTimers.current.delete(id);
    try {
      await pantryApi.toss(id);
      setTossedRecently(n => n + 1);
      showNotification('success', `${entry.item.ingredient_name} logged as tossed`);
    } catch (error) {
      console.error('Error recording tossed item:', error);
      showNotification('error', "Couldn't record that. The item is back in your pantry.");
      loadPantry();
    }
  };

  const handleAddAllStaplesToGrocery = async () => {
    if (lowStaples.length === 0) {
      showNotification('error', 'No low-stock staples to add');
      return;
    }
    try {
      for (const item of lowStaples) {
        await addToGroceryList(item);
      }
      showNotification('success', `Added ${lowStaples.length} low-stock staple${lowStaples.length > 1 ? 's' : ''} to grocery list!`);
    } catch (error) {
      console.error('Error adding staples to grocery:', error);
      showNotification('error', 'Failed to add staples to grocery list');
    }
  };

  const handleAddLowStockToGrocery = async (item: PantryItem) => {
    setLowStockMenuId(null);
    try {
      await addToGroceryList(item);
      showNotification('success', `${item.ingredient_name} added to grocery list!`);
    } catch (error) {
      console.error('Error adding to grocery list:', error);
      showNotification('error', 'Failed to add to grocery list');
    }
  };

  const handleSaveInlineExpiry = async (item: PantryItem) => {
    try {
      await pantryApi.update(item.id, {
        quantity: item.quantity,
        unit: item.unit,
        is_staple: item.is_staple,
        expiration_date: editingExpiryValue || undefined,
      });
      setEditingExpiryId(null);
      loadPantry();
      loadUseItUp();
    } catch {
      showNotification('error', 'Failed to update expiration date');
    }
  };

  const handleBarcodeDetected = async (code: string) => {
    setShowBarcodeScanner(false);
    setLookingUpBarcode(true);
    try {
      const { draft, productName } = await draftFromBarcode(code);
      setAddDraft(draft);
      setShowAddForm(true);
      showNotification('success', `Found "${productName}" — review and add it below.`);
    } catch {
      showNotification('error', 'No product found for that barcode. Try adding it manually.');
    } finally {
      setLookingUpBarcode(false);
    }
  };

  const categories = useMemo(
    () => Array.from(new Set(pantryItems.map(i => i.category || 'Other'))).sort(),
    [pantryItems]
  );

  const groupedItems = useMemo(() => {
    const q = itemQuery.trim().toLowerCase();
    return pantryItems
      .filter(item => !q || item.ingredient_name.toLowerCase().includes(q))
      .filter(item => !activeCategory || (item.category || 'Other') === activeCategory)
      .filter(item => !locationFilter || storageLocationOf(item) === locationFilter)
      .reduce((acc, item) => {
        const category = item.category || 'Other';
        (acc[category] = acc[category] || []).push(item);
        return acc;
      }, {} as Record<string, PantryItem[]>);
  }, [pantryItems, itemQuery, activeCategory, locationFilter]);

  const lowStaples = pantryItems.filter(item => item.is_staple && isLowStock(item.quantity));
  const locationCounts = useMemo(() => {
    const counts: Record<StorageLocation, number> = { fridge: 0, freezer: 0, pantry: 0 };
    for (const item of pantryItems) {
      const location = storageLocationOf(item);
      if (location) counts[location] += 1;
    }
    return counts;
  }, [pantryItems]);
  const hasLocations = STORAGE_LOCATIONS.some(location => locationCounts[location] > 0);

  if (loading) {
    return <div className={styles.loading}>Loading pantry...</div>;
  }

  return (
    <div className={styles.container}>
      {notification && (
        <div className={`${styles.notification} ${styles[notification.type]}`}>
          {notification.message}
        </div>
      )}
      <header className={styles.pageHeader}>
        <div className={styles.titleBlock}>
          <h1>Pantry</h1>
          <p className={styles.subtitle}>
            {pantryItems.length} item{pantryItems.length === 1 ? '' : 's'}
            {categories.length > 0 && ` in ${categories.length} categor${categories.length === 1 ? 'y' : 'ies'}`}
            {tossedRecently > 0 && ` · ${tossedRecently} tossed in the last 30 days`}
          </p>
        </div>
        <div className={styles.toolbar}>
          <Link to="/log" className={`btn btn-secondary ${styles.toolButton}`}>Log meal</Link>
          <button
            onClick={() => setShowBarcodeScanner(true)}
            className={`btn btn-secondary ${styles.toolButton}`}
            disabled={lookingUpBarcode}
            title="Scan a barcode"
          >
            <Icon name="barcode" size={18} />
            <span className={styles.toolLabel}>{lookingUpBarcode ? 'Looking up…' : 'Barcode'}</span>
          </button>
          <button
            onClick={() => setShowReceiptModal(true)}
            className={`btn btn-secondary ${styles.toolButton}`}
            title="Scan a receipt"
          >
            <Icon name="receipt" size={18} />
            <span className={styles.toolLabel}>Receipt</span>
          </button>
          <button
            onClick={() => setShowAddForm(!showAddForm)}
            className={`btn ${showAddForm ? 'btn-secondary' : 'btn-primary'}`}
          >
            {showAddForm ? <><Icon name="x" size={16} /> Cancel</> : <><Icon name="plus" size={16} strokeWidth={2.5} /> Add item</>}
          </button>
        </div>
      </header>

      {/* Things that need attention, kept to one compact row each. */}
      <UseItUpSection useItUp={useItUp} />

      {lowStaples.length > 0 && (
        <section className={`${styles.alertStrip} ${styles.alertStripQuiet}`}>
          <div className={styles.alertHead}>
            <Icon name="alert" size={18} />
            <strong>{lowStaples.length} staple{lowStaples.length > 1 ? 's' : ''} running low</strong>
          </div>
          <span className={styles.alertNames}>{lowStaples.map(i => i.ingredient_name).join(', ')}</span>
          <button onClick={handleAddAllStaplesToGrocery} className={`btn btn-secondary ${styles.alertAction}`}>
            <Icon name="cart" size={16} /> Add to list
          </button>
        </section>
      )}

      <LeftoversSection onError={showError} refreshKey={leftoversVersion} />

      {showAddForm && (
        <PantryAddForm
          pantryItems={pantryItems}
          draft={addDraft}
          setDraft={setAddDraft}
          ingredients={ingredients}
          reloadIngredients={loadIngredients}
          onSaved={() => { setShowAddForm(false); loadPantry(); }}
          onError={showError}
        />
      )}

      {editingItem && (
        <PantryEditModal
          key={editingItem.id}
          item={editingItem}
          ingredients={ingredients}
          reloadIngredients={loadIngredients}
          onSaved={() => { setEditingItem(null); loadPantry(); }}
          onError={showError}
          onClose={() => setEditingItem(null)}
        />
      )}

      {loadError && (
        <div className={styles.loadError} role="alert">
          <span>Couldn't load your pantry. What's shown may be out of date.</span>
          <button className="btn btn-secondary" onClick={loadPantry}>Try again</button>
        </div>
      )}

      {pantryItems.length === 0 ? (
        <div className={styles.empty}>
          <p>Your pantry is empty.</p>
          <p className={styles.emptyHint}>Add items one at a time, scan a barcode, or snap a grocery receipt to add everything at once.</p>
        </div>
      ) : (
        <>
          <div className={styles.listToolbar}>
            <div className={styles.searchWrap}>
              <Icon name="search" size={16} className={styles.searchIcon} />
              <input
                type="search"
                value={itemQuery}
                onChange={(e) => setItemQuery(e.target.value)}
                placeholder="Find an item"
                className={styles.search}
                aria-label="Search pantry"
              />
            </div>
            {hasLocations && (
              <div className={styles.categoryChips} role="group" aria-label="Storage location">
                <button
                  className={`chip ${locationFilter === null ? 'chip-active' : ''}`}
                  onClick={() => setLocationFilter(null)}
                  aria-pressed={locationFilter === null}
                >
                  All
                </button>
                {STORAGE_LOCATIONS.map(location => (
                  <button
                    key={location}
                    className={`chip ${locationFilter === location ? 'chip-active' : ''}`}
                    onClick={() => setLocationFilter(locationFilter === location ? null : location)}
                    aria-pressed={locationFilter === location}
                  >
                    {STORAGE_LABEL[location]} ({locationCounts[location]})
                  </button>
                ))}
              </div>
            )}
            {categories.length > 1 && (
              <div className={styles.categoryChips} role="group" aria-label="Categories">
                <button
                  className={`chip ${activeCategory === null ? 'chip-active' : ''}`}
                  onClick={() => setActiveCategory(null)}
                  aria-pressed={activeCategory === null}
                >
                  All
                </button>
                {categories.map(c => (
                  <button
                    key={c}
                    className={`chip ${activeCategory === c ? 'chip-active' : ''}`}
                    onClick={() => setActiveCategory(activeCategory === c ? null : c)}
                    aria-pressed={activeCategory === c}
                  >
                    {c}
                  </button>
                ))}
              </div>
            )}
          </div>

          {Object.keys(groupedItems).length === 0 ? (
            <div className={styles.empty}><p>No items match.</p></div>
          ) : (
            <div className={styles.categoriesGrid}>
              {Object.entries(groupedItems).map(([category, items]) => (
                <section key={category} className={styles.categoryCard}>
                  <h2 className={styles.categoryTitle}>
                    {category}
                    <span className={styles.categoryCount}>{items.length}</span>
                  </h2>
                  <ul className={styles.itemsList}>
                    {items.map((item) => (
                      <PantryItemRow
                        key={item.id}
                        item={item}
                        expiryEditValue={editingExpiryId === item.id ? editingExpiryValue : null}
                        onStartExpiryEdit={() => setEditingExpiryId(item.id)}
                        onExpiryValueChange={setEditingExpiryValue}
                        onSaveExpiry={() => handleSaveInlineExpiry(item)}
                        onCancelExpiryEdit={() => setEditingExpiryId(null)}
                        lowStockMenuOpen={lowStockMenuId === item.id}
                        onToggleLowStockMenu={() => setLowStockMenuId(lowStockMenuId === item.id ? null : item.id)}
                        onAddToGrocery={() => handleAddLowStockToGrocery(item)}
                        onEdit={() => setEditingItem(item)}
                        onRemove={() => handleRemoveItem(item)}
                      />
                    ))}
                  </ul>
                </section>
              ))}
            </div>
          )}

          {/* Recipe ideas come last: the pantry list is what this page is for. */}
          <PantryRecommendations notify={showNotification} />
        </>
      )}

      {showReceiptModal && (
        <ReceiptScanModal
          onClose={() => setShowReceiptModal(false)}
          onAdded={(message) => {
            showNotification('success', message);
            setShowReceiptModal(false);
            // New lots can change what's expiring soon, not just the list.
            loadPantry();
            loadUseItUp();
          }}
          onError={showError}
        />
      )}

      {showBarcodeScanner && (
        <Suspense fallback={null}>
          <BarcodeScanner
            onDetected={handleBarcodeDetected}
            onClose={() => setShowBarcodeScanner(false)}
          />
        </Suspense>
      )}

      {pendingRemovals.length > 0 && (
        <div className={styles.undoToastContainer}>
          {pendingRemovals.map(entry => (
            <div key={entry.id} className={styles.undoToast}>
              <span className={styles.undoToastText}>{entry.name} removed</span>
              <button className={styles.tossButton} onClick={() => handleTossRemoved(entry.id)}>
                Tossed it
              </button>
              <button className={styles.undoButton} onClick={() => handleUndoRemove(entry.id)}>
                Undo
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};

export default Pantry;
