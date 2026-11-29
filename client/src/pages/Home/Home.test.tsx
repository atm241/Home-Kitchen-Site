import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { addDays } from 'date-fns';
import { formatDate, getWeekEndDate, getWeekStartDate } from '../../utils/dateUtils';
import Home from './Home';

const mocks = vi.hoisted(() => ({
  getCombined: vi.fn(),
  generate: vi.fn(),
  deleteMeal: vi.fn(),
  clearRange: vi.fn(),
  getMonthly: vi.fn(),
  useItUp: vi.fn(),
  getThawReminders: vi.fn(),
  thaw: vi.fn(),
  getHistory: vi.fn(),
  plannerStatus: vi.fn(),
  recipeEstimates: vi.fn(),
}));

vi.mock('../../services/api', () => ({
  calendarApi: { getCombined: mocks.getCombined },
  mealsApi: { delete: mocks.deleteMeal, clearRange: mocks.clearRange },
  budgetApi: { getMonthly: mocks.getMonthly, getHistory: mocks.getHistory },
  pantryApi: { useItUp: mocks.useItUp, getThawReminders: mocks.getThawReminders, thaw: mocks.thaw },
  plannerApi: { status: mocks.plannerStatus },
  groceryApi: { generate: mocks.generate },
  storesApi: { recipeEstimates: mocks.recipeEstimates },
}));

vi.mock('../../components/ViewToggle/ViewToggle', () => ({ default: () => null }));
vi.mock('../../components/LogReceipt/LogReceiptDialog', () => ({ default: () => null }));

const CurrentLocation = () => {
  const location = useLocation();
  const state = location.state as { weekStartDate?: string } | null;
  return <output data-testid="location">{location.pathname}:{state?.weekStartDate}</output>;
};

describe('home week grocery action', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getCombined.mockImplementation(({ start_date }: { start_date: string }) => Promise.resolve({
      data: [{ id: 1, type: 'meal', date: start_date, title: 'Dinner', meal_type: 'dinner', recipe_id: 1, servings: 2 }],
    }));
    mocks.generate.mockResolvedValue({ data: [] });
    mocks.getMonthly.mockResolvedValue({ data: null });
    mocks.useItUp.mockResolvedValue({ data: { expiringItems: [], recipes: [] } });
    mocks.getThawReminders.mockResolvedValue({ data: [] });
    mocks.getHistory.mockResolvedValue({ data: [] });
    mocks.plannerStatus.mockResolvedValue({ data: { preferences: {}, budget: null, saved: true } });
    mocks.recipeEstimates.mockResolvedValue({
      data: {
        configured: true,
        store: { locationId: 'STORE1', name: 'Local Market' },
        items: [{ meal_id: 1, recipe_id: 1, recipe_servings: 2, estimated_cost: 9, priced_ingredients: 3, unpriced_ingredients: 0 }],
      },
    });
  });

  it('adds the selected week to groceries and opens that week', async () => {
    render(
      <MemoryRouter>
        <Home />
        <CurrentLocation />
      </MemoryRouter>
    );

    fireEvent.click(await screen.findByRole('button', { name: 'Shop for this week' }));

    const weekStartDate = getWeekStartDate();
    await waitFor(() => {
      expect(mocks.generate).toHaveBeenCalledWith({
        week_start_date: weekStartDate,
        week_end_date: getWeekEndDate(),
      });
      expect(screen.getByTestId('location')).toHaveTextContent(`/grocery:${weekStartDate}`);
    });
  });

  it('shows recipe costs and can sort the planned week from cheapest to priciest', async () => {
    const startDate = getWeekStartDate();
    mocks.getCombined.mockResolvedValue({
      data: [
        { id: 1, type: 'meal', date: startDate, title: 'Expensive recipe', meal_type: 'dinner', recipe_id: 1 },
        { id: 2, type: 'meal', date: startDate, title: 'Cheap recipe', meal_type: 'lunch', recipe_id: 2 },
      ],
    });
    mocks.recipeEstimates.mockResolvedValue({
      data: {
        configured: true,
        store: { locationId: 'STORE1', name: 'Local Market' },
        items: [
          { meal_id: 1, recipe_id: 1, recipe_servings: 2, estimated_cost: 18, priced_ingredients: 4, unpriced_ingredients: 0 },
          { meal_id: 2, recipe_id: 2, recipe_servings: 2, estimated_cost: 4, priced_ingredients: 3, unpriced_ingredients: 0 },
        ],
      },
    });

    render(
      <MemoryRouter>
        <Home />
        <CurrentLocation />
      </MemoryRouter>
    );

    expect(await screen.findByText('~$18.00 per recipe · ~$9.00 per serving')).toBeInTheDocument();
    fireEvent.change(screen.getByRole('combobox', { name: 'Sort planned meals' }), { target: { value: 'cost' } });

    const recipeLinks = screen.getAllByRole('link').filter((link) =>
      link.getAttribute('href')?.startsWith('/recipes/')
    );
    expect(recipeLinks.map((link) => link.textContent)).toEqual(['Cheap recipe', 'Expensive recipe']);
    expect(screen.getByText('~$4.00 per recipe · ~$2.00 per serving')).toBeInTheDocument();
  });

  const dueReminder = () => {
    const today = formatDate(new Date());
    const tomorrow = formatDate(addDays(new Date(), 1));
    mocks.getCombined.mockResolvedValue({
      data: [{ id: 1, type: 'meal', date: today, title: 'Chicken dinner', meal_type: 'dinner', recipe_id: 1 }],
    });
    mocks.getThawReminders.mockResolvedValue({
      data: [{
        meal_id: 1,
        recipe_id: 1,
        recipe_name: 'Chicken dinner',
        meal_date: tomorrow,
        meal_type: 'dinner',
        thaw_date: today,
        pantry_id: 7,
        ingredient_name: 'chicken breasts',
        quantity_to_thaw: 2,
        unit: 'count',
        quantity_on_hand: 1,
        unit_on_hand: 'count',
        enough_in_freezer: false,
        thaw_lead_days: 1,
      }],
    });
  };

  it('surfaces due thaw reminders on the week plan', async () => {
    dueReminder();
    render(<MemoryRouter><Home /></MemoryRouter>);

    expect(await screen.findByText('Move from freezer to fridge')).toBeInTheDocument();
    expect(screen.getAllByText(/freezer has 1 count for all planned meals/)).toHaveLength(2);
    expect(screen.getByText(/Thaw now/)).toBeInTheDocument();
  });

  it('marks a frozen item thawed and clears its reminders', async () => {
    dueReminder();
    mocks.thaw.mockResolvedValue({ data: {} });
    render(<MemoryRouter><Home /></MemoryRouter>);

    fireEvent.click(await screen.findByRole('button', { name: 'Mark thawed' }));

    await waitFor(() => expect(mocks.thaw).toHaveBeenCalledWith(7));
    await waitFor(() => expect(screen.queryByText('Move from freezer to fridge')).not.toBeInTheDocument());
    expect(screen.queryByText(/Thaw now/)).not.toBeInTheDocument();
  });

  it('refetches thaw reminders after a meal is removed', async () => {
    dueReminder();
    mocks.deleteMeal.mockResolvedValue({});
    render(<MemoryRouter><Home /></MemoryRouter>);

    await screen.findByText('Move from freezer to fridge');
    const callsBefore = mocks.getThawReminders.mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: 'Remove Chicken dinner' }));

    await waitFor(() => expect(mocks.getThawReminders.mock.calls.length).toBeGreaterThan(callsBefore));
  });
});
