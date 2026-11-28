import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getWeekEndDate, getWeekStartDate } from '../../utils/dateUtils';
import Home from './Home';

const mocks = vi.hoisted(() => ({
  getCombined: vi.fn(),
  generate: vi.fn(),
  deleteMeal: vi.fn(),
  clearRange: vi.fn(),
  getMonthly: vi.fn(),
  useItUp: vi.fn(),
  getHistory: vi.fn(),
  plannerStatus: vi.fn(),
}));

vi.mock('../../services/api', () => ({
  calendarApi: { getCombined: mocks.getCombined },
  mealsApi: { delete: mocks.deleteMeal, clearRange: mocks.clearRange },
  budgetApi: { getMonthly: mocks.getMonthly, getHistory: mocks.getHistory },
  pantryApi: { useItUp: mocks.useItUp },
  plannerApi: { status: mocks.plannerStatus },
  groceryApi: { generate: mocks.generate },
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
      data: [{ id: 1, type: 'meal', date: start_date, title: 'Dinner', meal_type: 'dinner' }],
    }));
    mocks.generate.mockResolvedValue({ data: [] });
    mocks.getMonthly.mockResolvedValue({ data: null });
    mocks.useItUp.mockResolvedValue({ data: { expiringItems: [], recipes: [] } });
    mocks.getHistory.mockResolvedValue({ data: [] });
    mocks.plannerStatus.mockResolvedValue({ data: { preferences: {}, budget: null, saved: true } });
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
});
