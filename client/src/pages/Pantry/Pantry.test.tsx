import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import Pantry from './Pantry';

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
});
