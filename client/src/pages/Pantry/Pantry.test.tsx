import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import Pantry from './Pantry';

const mocks = vi.hoisted(() => ({
  getAll: vi.fn(),
  update: vi.fn(),
  useItUp: vi.fn(),
  suggestedExpiry: vi.fn(),
  ingredients: vi.fn(),
  recommendations: vi.fn(),
}));

vi.mock('../../services/api', () => ({
  pantryApi: { getAll: mocks.getAll, update: mocks.update, useItUp: mocks.useItUp, suggestedExpiry: mocks.suggestedExpiry },
  ingredientsApi: { getAll: mocks.ingredients },
  recommendationsApi: { get: mocks.recommendations },
  recipesApi: {},
  groceryApi: {},
  receiptsApi: {},
  errorMessage: (_: unknown, fallback: string) => fallback,
  errorStatus: () => undefined,
}));

const items = [
  { id: 1, ingredient_id: 10, ingredient_name: 'Rice', category: 'Grains & Pasta', quantity: 8, unit: 'cup', is_staple: true },
  { id: 2, ingredient_id: 11, ingredient_name: 'Chicken', category: 'Proteins', quantity: 2, unit: 'lb', is_staple: false, is_frozen: true, thaw_lead_days: 2 },
];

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
  });

  it('shows the inventory, the use-soon strip and recipe ideas', async () => {
    renderPantry();
    expect(await screen.findByText('Rice')).toBeInTheDocument();
    expect(screen.getByText('2 items in 2 categories')).toBeInTheDocument();
    expect(screen.getByText('Spinach')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Spinach Omelette' })).toHaveAttribute('href', '/recipes/5');
    expect(await screen.findByRole('link', { name: 'Fried Rice' })).toBeInTheDocument();
    expect(screen.getByText('Need: egg')).toBeInTheDocument();
    // The frozen item gets the frozen filter chip; low stock shows on it.
    expect(screen.getByRole('button', { name: 'Frozen (1)' })).toBeInTheDocument();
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
});
