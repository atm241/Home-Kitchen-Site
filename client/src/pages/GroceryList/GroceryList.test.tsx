import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { addDays, format, startOfWeek } from 'date-fns';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import GroceryList from './GroceryList';

const mocks = vi.hoisted(() => ({
  getList: vi.fn(),
  generate: vi.fn(),
  addManual: vi.fn(),
  markPurchased: vi.fn(),
  update: vi.fn(),
  deleteItem: vi.fn(),
  clearList: vi.fn(),
  addPurchasedToPantry: vi.fn(),
  getCombined: vi.fn(),
  plannerStatus: vi.fn(),
  getIngredientCombos: vi.fn(),
}));

vi.mock('../../services/api', () => ({
  groceryApi: {
    getList: mocks.getList,
    generate: mocks.generate,
    addManual: mocks.addManual,
    markPurchased: mocks.markPurchased,
    update: mocks.update,
    delete: mocks.deleteItem,
    clearList: mocks.clearList,
    addPurchasedToPantry: mocks.addPurchasedToPantry,
  },
  calendarApi: { getCombined: mocks.getCombined },
  plannerApi: { status: mocks.plannerStatus },
  recommendationsApi: { getIngredientCombos: mocks.getIngredientCombos },
}));

vi.mock('../../components/StorePrices/StorePrices', () => ({ default: () => null }));
vi.mock('../../components/LogReceipt/LogReceiptDialog', () => ({ default: () => null }));

describe('grocery list week selection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getList.mockResolvedValue({ data: [] });
    mocks.generate.mockResolvedValue({ data: [] });
    mocks.getCombined.mockResolvedValue({ data: [{ type: 'meal' }, { type: 'event' }, { type: 'meal' }] });
    mocks.plannerStatus.mockResolvedValue({ data: { budget: null } });
    mocks.getIngredientCombos.mockResolvedValue({ data: [] });
  });

  it('loads and builds the list for the selected week', async () => {
    render(<MemoryRouter><GroceryList /></MemoryRouter>);
    await screen.findByText(/2 planned meals/);

    const thisWeek = startOfWeek(new Date(), { weekStartsOn: 0 });
    const nextWeek = addDays(thisWeek, 7);
    const nextWeekStart = format(nextWeek, 'yyyy-MM-dd');
    const nextWeekEnd = format(addDays(nextWeek, 6), 'yyyy-MM-dd');
    const range = `${format(nextWeek, 'MMM d')} – ${format(addDays(nextWeek, 6), 'MMM d')}`;

    fireEvent.click(screen.getByRole('button', { name: 'Next week' }));
    await screen.findByText(range);
    await waitFor(() => expect(mocks.getList).toHaveBeenLastCalledWith(nextWeekStart));

    fireEvent.click(screen.getByRole('button', { name: 'Build from plan' }));
    await waitFor(() => {
      expect(mocks.generate).toHaveBeenCalledWith({
        week_start_date: nextWeekStart,
        week_end_date: nextWeekEnd,
      });
    });

    it('opens the week passed from the meal plan', async () => {
      const nextWeek = addDays(startOfWeek(new Date(), { weekStartsOn: 0 }), 7);
      const nextWeekStart = format(nextWeek, 'yyyy-MM-dd');
      const nextWeekEnd = format(addDays(nextWeek, 6), 'yyyy-MM-dd');

      render(
        <MemoryRouter initialEntries={[{ pathname: '/grocery', state: { weekStartDate: nextWeekStart } }]}>
          <GroceryList />
        </MemoryRouter>
      );

      await screen.findByText(/2 planned meals/);
      await waitFor(() => {
        expect(mocks.getList).toHaveBeenCalledWith(nextWeekStart);
        expect(mocks.getCombined).toHaveBeenCalledWith({
          start_date: nextWeekStart,
          end_date: nextWeekEnd,
        });
      });
    });
  });
});
