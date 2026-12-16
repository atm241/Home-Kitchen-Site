import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import Pantry from './Pantry';
import { getWeekStartDate } from '../../utils/dateUtils';

const mocks = vi.hoisted(() => ({
  getAll: vi.fn(),
  add: vi.fn(),
  update: vi.fn(),
  getLeftovers: vi.fn(),
  updateLeftover: vi.fn(),
  useItUp: vi.fn(),
  suggestedExpiry: vi.fn(),
  ingredients: vi.fn(),
  recommendations: vi.fn(),
  parseReceipt: vi.fn(),
  reconcileReceipt: vi.fn(),
}));

vi.mock('../../services/api', () => ({
  pantryApi: {
    getAll: mocks.getAll,
    add: mocks.add,
    update: mocks.update,
    useItUp: mocks.useItUp,
    suggestedExpiry: mocks.suggestedExpiry,
    getLeftovers: mocks.getLeftovers,
    updateLeftover: mocks.updateLeftover,
    parseReceipt: mocks.parseReceipt,
    reconcileReceipt: mocks.reconcileReceipt,
  },
  ingredientsApi: { getAll: mocks.ingredients },
  recommendationsApi: { get: mocks.recommendations },
  recipesApi: {},
  groceryApi: {},
  receiptsApi: {},
  errorMessage: (_: unknown, fallback: string) => fallback,
  errorStatus: () => undefined,
}));

const items = [
  { id: 1, ingredient_id: 10, ingredient_name: 'Rice', category: 'Grains & Pasta', quantity: 8, unit: 'cup', is_staple: true, storage_location: 'pantry', lot_note: 'Costco pack' },
  // Saved before storage locations existed: only the frozen flag says where it is.
  { id: 2, ingredient_id: 11, ingredient_name: 'Chicken', category: 'Proteins', quantity: 2, unit: 'lb', is_staple: false, is_frozen: true, thaw_lead_days: 2 },
];

const chili = {
  id: 40, recipe_id: 7, name: 'Chili', servings_remaining: 2, storage_location: 'fridge',
  cooked_on: '2026-12-01', expiration_date: '2099-12-31', notes: null,
};

const rowFor = (name: string) => screen.getByText(name).closest('li') as HTMLElement;

const renderPantry = () => render(<MemoryRouter><Pantry /></MemoryRouter>);

describe('pantry page', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getAll.mockResolvedValue({ data: items });
    mocks.useItUp.mockResolvedValue({
      data: {
        expiringItems: [{ id: 3, ingredient_name: 'Spinach', days_until_expiry: 1, quantity: 1, unit: 'bag', expiration_date: '', category: 'Produce' }],
        recipes: [{ id: 5, name: 'Spinach Omelette', expiring_ingredient_count: 1, expiring_ingredients: [] }],
      },
    });
    mocks.ingredients.mockResolvedValue({ data: [] });
    mocks.recommendations.mockResolvedValue({
      data: [{ id: 9, name: 'Fried Rice', source: 'saved', matchPercentage: 80, missingIngredients: ['egg'], availableIngredients: [] }],
    });
    mocks.suggestedExpiry.mockResolvedValue({ data: { expiration_date: '2027-01-15' } });
    mocks.getLeftovers.mockResolvedValue({ data: [] });
  });

  it('shows the inventory, the use-soon strip and recipe ideas', async () => {
    renderPantry();
    expect(await screen.findByText('Rice')).toBeInTheDocument();
    expect(screen.getByText('2 items in 2 categories')).toBeInTheDocument();
    expect(screen.getByText('Spinach')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Spinach Omelette' })).toHaveAttribute('href', '/recipes/5');
    expect(await screen.findByRole('link', { name: 'Fried Rice' })).toBeInTheDocument();
    expect(screen.getByText('Need: egg')).toBeInTheDocument();
    // The frozen item counts toward the freezer filter; low stock shows on it.
    expect(screen.getByRole('button', { name: 'Freezer (1)' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Low' })).toBeInTheDocument();
  });

  it('keeps a half-typed new item when the form is closed and reopened', async () => {
    renderPantry();
    await screen.findByText('Rice');
    fireEvent.click(screen.getByRole('button', { name: 'Add item' }));
    fireEvent.change(screen.getByLabelText('Ingredient Name'), { target: { value: 'Oats' } });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add item' }));
    expect(screen.getByLabelText('Ingredient Name')).toHaveValue('Oats');
  });

  it('suggests an expiry date when the name is filled in', async () => {
    renderPantry();
    await screen.findByText('Rice');
    fireEvent.click(screen.getByRole('button', { name: 'Add item' }));
    fireEvent.blur(screen.getByLabelText('Ingredient Name'), { target: { value: 'Milk' } });
    await waitFor(() => expect(screen.getByLabelText(/Expiration Date/)).toHaveValue('2027-01-15'));
    expect(screen.getByText('· estimated')).toBeInTheDocument();
  });

  it('opens the edit modal with the item, including its thaw reminder', async () => {
    renderPantry();
    fireEvent.click(await screen.findByRole('button', { name: 'Edit Chicken' }));
    expect(screen.getByRole('heading', { name: 'Edit item' })).toBeInTheDocument();
    expect(screen.getByLabelText('Ingredient Name')).toHaveValue('Chicken');
    expect(screen.getByLabelText('Remind me to thaw')).toHaveValue('2');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('heading', { name: 'Edit item' })).not.toBeInTheDocument();
  });

  it('sets an expiry in place, starting from the suggested date', async () => {
    mocks.update.mockResolvedValue({ data: {} });
    renderPantry();
    fireEvent.click(await screen.findByRole('button', { name: '+ expiry' }));
    const input = await screen.findByDisplayValue('2027-01-15');
    fireEvent.change(input, { target: { value: '2027-02-01' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save date' }));
    await waitFor(() =>
      expect(mocks.update).toHaveBeenCalledWith(1, expect.objectContaining({ expiration_date: '2027-02-01' }))
    );
  });

  it('shows where each lot is kept, with its note', async () => {
    renderPantry();
    await screen.findByText('Rice');
    expect(within(rowFor('Rice')).getByText('Pantry')).toBeInTheDocument();
    expect(within(rowFor('Rice')).getByText('Costco pack')).toBeInTheDocument();
    expect(within(rowFor('Chicken')).getByText('Freezer')).toBeInTheDocument();
  });

  it('filters the list by storage location', async () => {
    renderPantry();
    await screen.findByText('Rice');
    const locations = screen.getByRole('group', { name: 'Storage location' });
    expect(within(locations).getByRole('button', { name: 'Fridge (0)' })).toBeInTheDocument();

    fireEvent.click(within(locations).getByRole('button', { name: 'Freezer (1)' }));
    expect(within(locations).getByRole('button', { name: 'Freezer (1)' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText('Chicken')).toBeInTheDocument();
    expect(screen.queryByText('Rice')).not.toBeInTheDocument();

    fireEvent.click(within(locations).getByRole('button', { name: 'All' }));
    expect(screen.getByText('Rice')).toBeInTheDocument();
  });

  it('starts a separate lot when adding the same ingredient somewhere else', async () => {
    mocks.ingredients.mockResolvedValue({ data: [{ id: 11, name: 'Chicken' }] });
    mocks.add.mockResolvedValue({ data: {} });
    renderPantry();
    await screen.findByText('Rice');
    fireEvent.click(screen.getByRole('button', { name: 'Add item' }));
    fireEvent.change(screen.getByLabelText('Ingredient Name'), { target: { value: 'Chicken' } });
    fireEvent.change(screen.getByLabelText('Quantity'), { target: { value: '1.5' } });
    fireEvent.click(screen.getByLabelText('Fridge'));
    fireEvent.change(screen.getByLabelText('Lot note (optional)'), { target: { value: 'fresh' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add to pantry' }));
    await waitFor(() =>
      expect(mocks.add).toHaveBeenCalledWith(expect.objectContaining({
        ingredient_id: 11,
        quantity: 1.5,
        storage_location: 'fridge',
        is_frozen: false,
        lot_note: 'fresh',
        create_new_lot: true,
      }))
    );
  });

  it('picking the freezer swaps the expiry for a thaw reminder', async () => {
    renderPantry();
    await screen.findByText('Rice');
    fireEvent.click(screen.getByRole('button', { name: 'Add item' }));
    expect(screen.getByLabelText(/Expiration Date/)).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText('Freezer'));
    expect(screen.getByLabelText('Remind me to thaw')).toBeInTheDocument();
    expect(screen.queryByLabelText(/Expiration Date/)).not.toBeInTheDocument();
  });

  it('shows leftovers and takes a serving off with one tap', async () => {
    mocks.getLeftovers.mockResolvedValue({ data: [chili] });
    mocks.updateLeftover.mockResolvedValue({ data: { ...chili, servings_remaining: 1 } });
    renderPantry();
    const leftovers = await screen.findByRole('region', { name: /Leftovers/ });
    expect(within(leftovers).getByRole('link', { name: 'Chili' })).toHaveAttribute('href', '/recipes/7');
    expect(within(leftovers).getByText('2 servings left')).toBeInTheDocument();
    expect(within(leftovers).getByText('Fridge')).toBeInTheDocument();

    fireEvent.click(within(leftovers).getByRole('button', { name: 'Ate a serving of Chili' }));
    await waitFor(() => expect(mocks.updateLeftover).toHaveBeenCalledWith(40, { servings_remaining: 1 }));
    expect(await within(leftovers).findByText('1 serving left')).toBeInTheDocument();
  });

  it('drops a leftover once its last serving is eaten', async () => {
    mocks.getLeftovers.mockResolvedValue({ data: [{ ...chili, servings_remaining: 1 }] });
    mocks.updateLeftover.mockResolvedValue({ data: { deleted: true, id: 40 } });
    renderPantry();
    fireEvent.click(await screen.findByRole('button', { name: 'Ate a serving of Chili' }));
    await waitFor(() => expect(mocks.updateLeftover).toHaveBeenCalledWith(40, { servings_remaining: 0 }));
    await waitFor(() => expect(screen.queryByText('Chili')).not.toBeInTheDocument());
    // With nothing left the section shrinks to a single action.
    expect(screen.getByRole('button', { name: 'Log leftovers' })).toBeInTheDocument();
  });

  it('moves a leftover to the freezer', async () => {
    mocks.getLeftovers.mockResolvedValue({ data: [chili] });
    mocks.updateLeftover.mockResolvedValue({ data: { ...chili, storage_location: 'freezer' } });
    renderPantry();
    fireEvent.click(await screen.findByRole('button', { name: 'Move Chili to Freezer' }));
    await waitFor(() => expect(mocks.updateLeftover).toHaveBeenCalledWith(40, { storage_location: 'freezer' }));
    expect(await screen.findByRole('button', { name: 'Move Chili to Fridge' })).toBeInTheDocument();
  });

  it('saves a scanned receipt in one request: stock, prices, total and list check-offs', async () => {
    mocks.parseReceipt.mockResolvedValue({
      data: {
        items: [
          { ingredient_id: 20, name: 'Milk', quantity: 1, unit: 'gallon', category: 'Dairy', expiration_date: '2026-12-15', price: 3.29, package_size: '1 gal' },
          { ingredient_id: 21, name: 'Rice', quantity: 1, unit: 'bag', category: 'Grains & Pasta', expiration_date: null, price: null },
        ],
        total: 12.5,
        store: 'Costco',
        purchased_on: '2026-12-06',
      },
    });
    mocks.reconcileReceipt.mockResolvedValue({
      data: { receipt_id: 7, stocked_count: 2, priced_count: 2, checked_off_count: 1 },
    });
    renderPantry();
    await screen.findByText('Rice');
    fireEvent.click(screen.getByRole('button', { name: 'Receipt' }));
    const photo = new File(['receipt'], 'receipt.jpg', { type: 'image/jpeg' });
    fireEvent.change(screen.getByLabelText('Receipt photo'), { target: { files: [photo] } });
    fireEvent.click(await screen.findByRole('button', { name: 'Extract Items from Receipt' }));

    // The scan's price and a storage spot picked from the category.
    expect(await screen.findByLabelText('Price of Milk')).toHaveValue(3.29);
    expect(screen.getByLabelText('Where Milk goes')).toHaveValue('fridge');
    expect(screen.getByLabelText('Where Rice goes')).toHaveValue('pantry');
    expect(screen.getByLabelText(/check off matching items/)).toBeChecked();

    fireEvent.change(screen.getByLabelText('Price of Rice'), { target: { value: '8.99' } });
    fireEvent.change(screen.getByLabelText('Where Milk goes'), { target: { value: 'freezer' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add 2 Items to Pantry' }));

    await waitFor(() => expect(mocks.reconcileReceipt).toHaveBeenCalledTimes(1));
    expect(mocks.reconcileReceipt).toHaveBeenCalledWith({
      store_name: 'Costco',
      purchased_on: '2026-12-06',
      total: 12.5,
      week_start_date: getWeekStartDate(),
      items: [
        expect.objectContaining({
          ingredient_id: 20, name: 'Milk', storage_location: 'freezer', price: 3.29, package_size: '1 gal',
          // Frozen: the fridge expiry from the scan no longer applies.
          expiration_date: null, stock_pantry: true,
        }),
        expect.objectContaining({ ingredient_id: 21, name: 'Rice', storage_location: 'pantry', price: 8.99, stock_pantry: true }),
      ],
    });
    expect(mocks.add).not.toHaveBeenCalled();
    expect(await screen.findByText(
      'Stocked 2 items, logged 2 prices, checked off 1 grocery item, counted $12.50 toward your budget'
    )).toBeInTheDocument();
    // The pantry and the use-soon strip both refresh.
    await waitFor(() => expect(mocks.getAll).toHaveBeenCalledTimes(2));
    expect(mocks.useItUp).toHaveBeenCalledTimes(2);
  });

  it('leaves the total and the grocery list alone when those boxes are unchecked', async () => {
    mocks.parseReceipt.mockResolvedValue({
      data: {
        items: [{ ingredient_id: 20, name: 'Milk', quantity: 1, unit: 'gallon', category: 'Dairy', expiration_date: null }],
        total: 3.29, store: null, purchased_on: null,
      },
    });
    mocks.reconcileReceipt.mockResolvedValue({
      data: { receipt_id: null, stocked_count: 1, priced_count: 0, checked_off_count: 0 },
    });
    renderPantry();
    await screen.findByText('Rice');
    fireEvent.click(screen.getByRole('button', { name: 'Receipt' }));
    fireEvent.change(screen.getByLabelText('Receipt photo'), { target: { files: [new File(['r'], 'r.png', { type: 'image/png' })] } });
    fireEvent.click(await screen.findByRole('button', { name: 'Extract Items from Receipt' }));
    await screen.findByLabelText('Price of Milk');
    fireEvent.click(screen.getByLabelText('Count toward my grocery budget'));
    fireEvent.click(screen.getByLabelText(/check off matching items/));
    fireEvent.click(screen.getByRole('button', { name: 'Add 1 Item to Pantry' }));

    await waitFor(() => expect(mocks.reconcileReceipt).toHaveBeenCalledWith(expect.objectContaining({
      total: null,
      week_start_date: null,
      store_name: null,
      items: [expect.objectContaining({ price: null })],
    })));
    expect(await screen.findByText('Stocked 1 item')).toBeInTheDocument();
  });
});
