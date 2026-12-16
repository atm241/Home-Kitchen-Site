import React, { useState } from 'react';
import { ingredientsApi, pantryApi } from '../../services/api';
import { Ingredient, PantryItem, StorageLocation } from '../../types';
import { STORAGE_LABEL } from '../../components/StorageBadge/StorageBadge';
import {
  AddItemDraft,
  CATEGORY_OPTIONS,
  EMPTY_DRAFT,
  STORAGE_LOCATIONS,
  THAW_LEAD_OPTIONS,
  UNIT_OPTIONS,
  fetchSuggestedExpiry,
  needsNewLot,
  storageLocationOf,
  thawLeadLabel,
} from './pantryUtils';
import styles from './Pantry.module.css';

const CategoryOptions = () => (
  <>{CATEGORY_OPTIONS.map((c) => <option key={c} value={c}>{c}</option>)}</>
);

const UnitOptions = () => (
  <>{UNIT_OPTIONS.map((u) => <option key={u.value} value={u.value}>{u.label}</option>)}</>
);

const ThawLeadOptions = () => (
  <>{THAW_LEAD_OPTIONS.map((days) => <option key={days} value={days}>{thawLeadLabel(days)}</option>)}</>
);

/** Fridge / Freezer / Pantry, as one row of radio pills. */
const StorageLocationPicker: React.FC<{
  name: string;
  value: StorageLocation | null;
  onChange: (location: StorageLocation) => void;
}> = ({ name, value, onChange }) => (
  <fieldset className={styles.locationPicker}>
    <legend>Stored in</legend>
    <div className={styles.locationOptions}>
      {STORAGE_LOCATIONS.map((location) => (
        <label key={location} className={`${styles.locationOption} ${value === location ? styles.locationOptionActive : ''}`}>
          <input
            type="radio"
            name={name}
            value={location}
            checked={value === location}
            onChange={() => onChange(location)}
          />
          {STORAGE_LABEL[location]}
        </label>
      ))}
    </div>
  </fieldset>
);

const LotNoteInput: React.FC<{ id: string; value: string; onChange: (value: string) => void }> = ({ id, value, onChange }) => (
  <div className={styles.formGroup}>
    <label htmlFor={id}>Lot note (optional)</label>
    <input
      type="text"
      id={id}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      placeholder="e.g., opened, Costco pack"
      maxLength={60}
      className={styles.input}
    />
  </div>
);

interface SharedProps {
  /** Known ingredients, to reuse an existing one by name rather than create a duplicate. */
  ingredients: Ingredient[];
  reloadIngredients: () => Promise<void>;
  onSaved: () => void;
  onError: (message: string) => void;
}

interface AddFormProps extends SharedProps {
  /** What's on hand already, to tell a new lot from more of an existing one. */
  pantryItems: PantryItem[];
  draft: AddItemDraft;
  setDraft: React.Dispatch<React.SetStateAction<AddItemDraft>>;
}

/** Inline "Add an item" card. Its draft is owned by the page so a barcode scan can fill it in. */
export const PantryAddForm: React.FC<AddFormProps> = ({ pantryItems, draft, setDraft, ingredients, reloadIngredients, onSaved, onError }) => {
  const { item: newItem, expiryWasSuggested } = draft;
  const setNewItem = (item: AddItemDraft['item']) => setDraft((prev) => ({ ...prev, item }));
  const setLocation = (location: StorageLocation) =>
    setNewItem({ ...newItem, storage_location: location, is_frozen: location === 'freezer' });

  const suggestExpiryFor = async (name: string, category: string) => {
    if (newItem.expiration_date && !expiryWasSuggested) return;
    const suggested = await fetchSuggestedExpiry(name, category);
    if (!suggested) return;
    setDraft((prev) => ({ item: { ...prev.item, expiration_date: suggested }, expiryWasSuggested: true }));
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      // Reuse the ingredient if it exists, so the pantry and recipes match on it
      let ingredient = ingredients.find(
        (ing) => ing.name.toLowerCase() === newItem.ingredient_name.toLowerCase()
      );
      if (!ingredient) {
        const response = await ingredientsApi.create({
          name: newItem.ingredient_name,
          category: newItem.category,
        });
        ingredient = response.data;
        await reloadIngredients();
      }

      const expirationDate = (!newItem.is_frozen && newItem.expiration_date) || '';
      await pantryApi.add({
        ingredient_id: ingredient.id,
        quantity: parseFloat(newItem.quantity),
        unit: newItem.unit,
        is_staple: newItem.is_staple,
        expiration_date: expirationDate || undefined,
        is_frozen: newItem.is_frozen,
        thaw_lead_days: newItem.thaw_lead_days,
        storage_location: newItem.storage_location,
        lot_note: newItem.lot_note.trim() || undefined,
        ...(needsNewLot(pantryItems, ingredient.id, newItem.storage_location, expirationDate) && { create_new_lot: true }),
      });

      setDraft(EMPTY_DRAFT);
      onSaved();
    } catch (error) {
      console.error('Error adding pantry item:', error);
      onError('Failed to add item to pantry');
    }
  };

  return (
    <div className={styles.addFormCard}>
      <h2>Add an item</h2>
      <form onSubmit={handleSubmit} className={styles.addForm}>
        <div className={styles.formRow}>
          <div className={styles.formGroup}>
            <label htmlFor="ingredient_name">Ingredient Name</label>
            <input
              type="text"
              id="ingredient_name"
              value={newItem.ingredient_name}
              onChange={(e) => setNewItem({ ...newItem, ingredient_name: e.target.value })}
              onBlur={(e) => suggestExpiryFor(e.target.value, newItem.category)}
              placeholder="e.g., Olive Oil, Rice, Tomatoes"
              className={styles.input}
              required
            />
          </div>
          <div className={styles.formGroup}>
            <label htmlFor="category">Category</label>
            <select
              id="category"
              value={newItem.category}
              onChange={(e) => {
                const cat = e.target.value;
                setNewItem({ ...newItem, category: cat });
                suggestExpiryFor(newItem.ingredient_name, cat);
              }}
              className={styles.select}
            >
              <CategoryOptions />
            </select>
          </div>
        </div>
        <div className={styles.formRow}>
          <div className={styles.formGroup}>
            <label htmlFor="quantity">Quantity</label>
            <input
              type="number"
              id="quantity"
              step="0.1"
              value={newItem.quantity}
              onChange={(e) => setNewItem({ ...newItem, quantity: e.target.value })}
              placeholder="1.5"
              className={styles.input}
              required
            />
          </div>
          <div className={styles.formGroup}>
            <label htmlFor="unit">Unit</label>
            <select
              id="unit"
              value={newItem.unit}
              onChange={(e) => setNewItem({ ...newItem, unit: e.target.value })}
              className={styles.select}
            >
              <UnitOptions />
            </select>
          </div>
        </div>
        <div className={styles.formRow}>
          <StorageLocationPicker name="storage_location" value={newItem.storage_location} onChange={setLocation} />
          <LotNoteInput
            id="lot_note"
            value={newItem.lot_note}
            onChange={(lot_note) => setNewItem({ ...newItem, lot_note })}
          />
        </div>
        <div className={styles.formRow}>
          <div className={styles.formGroup}>
            <label className={styles.checkboxLabel}>
              <input
                type="checkbox"
                checked={newItem.is_staple}
                onChange={(e) => setNewItem({ ...newItem, is_staple: e.target.checked })}
                className={styles.checkbox}
              />
              <span>Mark as staple (always keep in stock)</span>
            </label>
          </div>
          {newItem.is_frozen ? (
            <div className={styles.formGroup}>
              <label htmlFor="thaw_lead_days">Remind me to thaw</label>
              <select
                id="thaw_lead_days"
                value={newItem.thaw_lead_days}
                onChange={(e) => setNewItem({ ...newItem, thaw_lead_days: Number(e.target.value) })}
                className={styles.select}
              >
                <ThawLeadOptions />
              </select>
            </div>
          ) : (
            <div className={styles.formGroup}>
              <label htmlFor="expiration_date">
                Expiration Date (optional)
                {expiryWasSuggested && newItem.expiration_date && (
                  <span className={styles.suggestedHint}> · estimated</span>
                )}
              </label>
              <input
                type="date"
                id="expiration_date"
                value={newItem.expiration_date}
                onChange={(e) =>
                  setDraft({ item: { ...newItem, expiration_date: e.target.value }, expiryWasSuggested: false })
                }
                className={styles.input}
              />
            </div>
          )}
        </div>
        <button type="submit" className="btn btn-primary">
          Add to pantry
        </button>
      </form>
    </div>
  );
};

interface EditModalProps extends SharedProps {
  item: PantryItem;
  onClose: () => void;
}

/** "Edit item" modal. Mount it with a key per item so it starts from that item's values. */
export const PantryEditModal: React.FC<EditModalProps> = ({ item, ingredients, reloadIngredients, onSaved, onError, onClose }) => {
  const [editingItem, setEditingItem] = useState(item);
  const location = storageLocationOf(editingItem);

  const handleSave = async () => {
    try {
      // Name and category belong to the ingredient, not the pantry row
      const ingredient = ingredients.find((ing) => ing.id === editingItem.ingredient_id);
      if (ingredient) {
        const nameChanged = editingItem.ingredient_name !== ingredient.name;
        const categoryChanged = editingItem.category !== ingredient.category;
        if (nameChanged || categoryChanged) {
          await ingredientsApi.update(ingredient.id, {
            name: editingItem.ingredient_name,
            category: editingItem.category,
          });
          await reloadIngredients();
        }
      }

      await pantryApi.update(editingItem.id, {
        quantity: editingItem.quantity,
        unit: editingItem.unit,
        is_staple: editingItem.is_staple,
        expiration_date: editingItem.expiration_date || undefined,
        is_frozen: location === 'freezer',
        thaw_lead_days: editingItem.thaw_lead_days ?? 1,
        ...(location && { storage_location: location }),
        lot_note: editingItem.lot_note?.trim() || null,
      });
      onSaved();
    } catch (error) {
      console.error('Error updating pantry item:', error);
      onError('Failed to update item');
    }
  };

  return (
    <div className={styles.modal}>
      <div className={styles.modalContent}>
        <h2>Edit item</h2>
        <div className={styles.editForm}>
          <div className={styles.formGroup}>
            <label htmlFor="edit_ingredient_name">Ingredient Name</label>
            <input
              type="text"
              id="edit_ingredient_name"
              value={editingItem.ingredient_name}
              onChange={(e) => setEditingItem({ ...editingItem, ingredient_name: e.target.value })}
              className={styles.input}
              required
            />
          </div>
          <div className={styles.formGroup}>
            <label htmlFor="edit_category">Category</label>
            <select
              id="edit_category"
              value={editingItem.category || 'Other'}
              onChange={(e) => setEditingItem({ ...editingItem, category: e.target.value })}
              className={styles.select}
            >
              <CategoryOptions />
            </select>
          </div>
          <div className={styles.formRow}>
            <div className={styles.formGroup}>
              <label htmlFor="edit_quantity">Quantity</label>
              <input
                type="number"
                id="edit_quantity"
                step="0.1"
                value={editingItem.quantity || ''}
                onChange={(e) => setEditingItem({ ...editingItem, quantity: parseFloat(e.target.value) })}
                className={styles.input}
                required
              />
            </div>
            <div className={styles.formGroup}>
              <label htmlFor="edit_unit">Unit</label>
              <select
                id="edit_unit"
                value={editingItem.unit || ''}
                onChange={(e) => setEditingItem({ ...editingItem, unit: e.target.value })}
                className={styles.select}
              >
                <UnitOptions />
              </select>
            </div>
          </div>
          <div className={styles.formGroup}>
            <label className={styles.checkboxLabel}>
              <input
                type="checkbox"
                checked={editingItem.is_staple}
                onChange={(e) => setEditingItem({ ...editingItem, is_staple: e.target.checked })}
                className={styles.checkbox}
              />
              <span>Mark as staple</span>
            </label>
          </div>
          <StorageLocationPicker
            name="edit_storage_location"
            value={location}
            onChange={(next) => setEditingItem({ ...editingItem, storage_location: next, is_frozen: next === 'freezer' })}
          />
          <LotNoteInput
            id="edit_lot_note"
            value={editingItem.lot_note || ''}
            onChange={(lot_note) => setEditingItem({ ...editingItem, lot_note })}
          />
          {location === 'freezer' && (
            <div className={styles.formGroup}>
              <label htmlFor="edit_thaw_lead_days">Remind me to thaw</label>
              <select
                id="edit_thaw_lead_days"
                value={editingItem.thaw_lead_days ?? 1}
                onChange={(e) => setEditingItem({ ...editingItem, thaw_lead_days: Number(e.target.value) })}
                className={styles.select}
              >
                <ThawLeadOptions />
              </select>
            </div>
          )}
          <div className={styles.formGroup}>
            <label htmlFor="edit_expiration_date">Expiration Date (optional)</label>
            <input
              type="date"
              id="edit_expiration_date"
              value={editingItem.expiration_date || ''}
              onChange={(e) => setEditingItem({ ...editingItem, expiration_date: e.target.value })}
              className={styles.input}
            />
          </div>
          <div className={styles.modalActions}>
            <button onClick={handleSave} className="btn btn-primary">
              Save changes
            </button>
            <button onClick={onClose} className="btn btn-secondary">
              Cancel
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
