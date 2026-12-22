import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import QuickLog from './QuickLog';

const mocks = vi.hoisted(() => ({ getAll: vi.fn(), events: vi.fn(), history: vi.fn(), log: vi.fn(), undo: vi.fn() }));

vi.mock('../../services/api', () => ({
  pantryApi: { getAll: mocks.getAll, events: mocks.events },
  cookHistoryApi: { getAll: mocks.history, log: mocks.log, delete: mocks.undo },
  errorMessage: (_: unknown, fallback: string) => fallback,
}));
vi.mock('../../hooks/useHouseholdSync', () => ({ useHouseholdSync: () => {} }));

const item = (id: number, ingredient_name: string, quantity: unknown, unit: string, extra: object = {}) => ({
  id, ingredient_id: id, ingredient_name, quantity, unit, category: 'Proteins', is_staple: false, storage_location: 'fridge', ...extra,
});

// The API sends amounts as strings, as Postgres numerics.
const pantry = [item(1, 'Bacon', '1.00', 'pack'), item(2, 'Eggs', '12.00', 'count'), item(3, 'Rice', '4.00', 'cup')];

const show = async () => {
  render(<MemoryRouter><QuickLog /></MemoryRouter>);
  await screen.findByRole('button', { name: 'Eggs' });
};
const submit = () => fireEvent.click(screen.getByRole('button', { name: 'Log it' }));

describe('quick log', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getAll.mockResolvedValue({ data: pantry });
    mocks.events.mockResolvedValue({ data: [] });
    mocks.history.mockResolvedValue({ data: [] });
    mocks.log.mockResolvedValue({ data: { id: 70, deducted_count: 2 } });
    mocks.undo.mockResolvedValue({ data: { restored: 2 } });
  });

  it('logs two eggs and some bacon without a recipe, and can undo it', async () => {
    await show();
    expect(screen.getByRole('button', { name: 'Log it' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Eggs' }));
    fireEvent.click(screen.getByRole('button', { name: 'More Eggs' }));
    fireEvent.click(screen.getByRole('button', { name: 'Bacon' }));
    submit();
    await waitFor(() => expect(mocks.log).toHaveBeenCalledWith({
      recipe_name: 'Eggs and Bacon',
      deductions: [{ pantry_id: 2, deduct_quantity: 2 }, { pantry_id: 1, deduct_quantity: 0.25 }],
    }));
    fireEvent.click(await screen.findByRole('button', { name: 'Undo' }));
    await waitFor(() => expect(mocks.undo).toHaveBeenCalledWith(70, true));
    expect(await screen.findByText(/Undone/)).toBeInTheDocument();
  });

  it('logs food that is not in the pantry', async () => {
    await show();
    fireEvent.change(screen.getByLabelText('Find or add a food'), { target: { value: 'toast' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add “toast”' }));
    submit();
    await waitFor(() => expect(mocks.log).toHaveBeenCalledWith({ recipe_name: 'Toast' }));
  });

  it('takes the whole lot when it was used up', async () => {
    await show();
    fireEvent.click(screen.getByRole('button', { name: 'Bacon' }));
    fireEvent.click(screen.getByRole('button', { name: 'Used up all the Bacon' }));
    submit();
    await waitFor(() => expect(mocks.log).toHaveBeenCalledWith({
      recipe_name: 'Bacon', deductions: [{ pantry_id: 1, remove_lot: true }],
    }));
  });

  it('never takes more than is there', async () => {
    mocks.getAll.mockResolvedValue({ data: [item(2, 'Eggs', '1.00', 'count')] });
    await show();
    fireEvent.click(screen.getByRole('button', { name: 'Eggs' }));
    expect(screen.getByRole('button', { name: 'More Eggs' })).toBeDisabled();
  });

  it('repeats a recent small meal in one tap, with the amounts from last time', async () => {
    mocks.history.mockResolvedValue({ data: [
      { id: 9, recipe_name: 'Eggs and Bacon', recipe_id: null, cooked_at: new Date().toISOString() },
      { id: 8, recipe_name: 'Chili', recipe_id: 4, cooked_at: new Date().toISOString() },
    ] });
    mocks.events.mockResolvedValue({ data: [
      { id: 1, kind: 'used', item_name: 'Eggs', quantity: '3.00', unit: 'count', cook_history_id: 9 },
      { id: 2, kind: 'used', item_name: 'Bacon', quantity: '0.50', unit: 'pack', cook_history_id: 9 },
    ] });
    await show();
    const again = screen.getByRole('region', { name: 'Have it again' });
    expect(within(again).queryByText('Chili')).not.toBeInTheDocument();
    fireEvent.click(within(again).getByRole('button', { name: /Eggs and Bacon/ }));
    await waitFor(() => expect(mocks.log).toHaveBeenCalledWith({
      recipe_name: 'Eggs and Bacon',
      deductions: [{ pantry_id: 2, deduct_quantity: 3 }, { pantry_id: 1, deduct_quantity: 0.5 }],
    }));
  });

  it('still logs by name when the pantry cannot load, and keeps the picks if logging fails', async () => {
    mocks.getAll.mockRejectedValue(new Error('offline'));
    mocks.log.mockRejectedValue(new Error('offline'));
    render(<MemoryRouter><QuickLog /></MemoryRouter>);
    expect(await screen.findByText(/Couldn't load your pantry/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Find or add a food'), { target: { value: 'eggs' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add “eggs”' }));
    submit();
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't log that");
    expect(screen.getByRole('button', { name: 'Remove eggs' })).toBeInTheDocument();
  });
});
