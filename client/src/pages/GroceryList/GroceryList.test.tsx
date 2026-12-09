import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { addDays, format, startOfWeek } from 'date-fns';
import { MemoryRouter } from 'react-router-dom';
import { AxiosError } from 'axios';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import GroceryList from './GroceryList';
import { forgetPending, readPending } from '../../utils/groceryQueue';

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
  getAisleOrder: vi.fn(),
  saveAisleOrder: vi.fn(),
  // What the (mocked) store prices panel reports; null = no store chosen.
  estimate: null as unknown,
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
  storesApi: { getAisleOrder: mocks.getAisleOrder, saveAisleOrder: mocks.saveAisleOrder },
  errorMessage: (_: unknown, fallback: string) => fallback,
}));

vi.mock('../../components/StorePrices/StorePrices', async () => {
  const { useEffect } = await import('react');
  const StorePrices = ({ onEstimate }: { onEstimate: (e: unknown) => void }) => {
    useEffect(() => { if (mocks.estimate) onEstimate(mocks.estimate); }, [onEstimate]);
    return null;
  };
  return { default: StorePrices };
});
vi.mock('../../components/StorePrices/PriceBookDialog', () => ({ default: () => null }));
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

describe('grocery list on more than one phone', () => {
  const week = format(startOfWeek(new Date(), { weekStartsOn: 0 }), 'yyyy-MM-dd');
  const item = (id: number, name: string, is_purchased = false) => ({
    id, ingredient_id: id, ingredient_name: name, category: 'Produce', quantity: 1, unit: 'unit',
    is_purchased, week_start_date: week,
  });

  beforeEach(() => {
    vi.clearAllMocks();
    forgetPending();
    mocks.getCombined.mockResolvedValue({ data: [] });
    mocks.plannerStatus.mockResolvedValue({ data: { budget: null } });
    mocks.getIngredientCombos.mockResolvedValue({ data: [] });
  });
  afterEach(() => vi.useRealTimers());

  it('picks up items added on another phone without a reload', async () => {
    mocks.getList.mockResolvedValue({ data: [item(1, 'Lemons')] });
    render(<MemoryRouter><GroceryList /></MemoryRouter>);
    await screen.findByText('Lemons');

    mocks.getList.mockResolvedValue({ data: [item(1, 'Lemons'), item(2, 'Milk')] });
    act(() => { window.dispatchEvent(new Event('focus')); });
    expect(await screen.findByText('Milk')).toBeInTheDocument();
  });

  it('keeps check-offs on the phone with no signal and sends them when it returns', async () => {
    mocks.getList.mockResolvedValue({ data: [item(1, 'Lemons')] });
    mocks.markPurchased.mockRejectedValue(new AxiosError('Network Error', 'ERR_NETWORK'));
    render(<MemoryRouter><GroceryList /></MemoryRouter>);

    fireEvent.click(await screen.findByRole('button', { name: 'Check off Lemons' }));
    expect(await screen.findByText(/1 check-off saved on this phone/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Uncheck Lemons' })).toBeInTheDocument();
    expect(readPending()).toEqual({ 1: true });

    // A refresh from the server's (older) copy doesn't undo the tap.
    act(() => { window.dispatchEvent(new Event('focus')); });
    await waitFor(() => expect(mocks.markPurchased).toHaveBeenCalledTimes(2));
    expect(screen.getByRole('button', { name: 'Uncheck Lemons' })).toBeInTheDocument();

    mocks.markPurchased.mockResolvedValue({ data: {} });
    mocks.getList.mockResolvedValue({ data: [item(1, 'Lemons', true)] });
    act(() => { window.dispatchEvent(new Event('online')); });
    await waitFor(() => expect(screen.queryByText(/saved on this phone/)).not.toBeInTheDocument());
    expect(mocks.markPurchased).toHaveBeenLastCalledWith(1, true);
    expect(readPending()).toEqual({});
  });
});

describe('shopping by aisle', () => {
  const week = format(startOfWeek(new Date(), { weekStartsOn: 0 }), 'yyyy-MM-dd');
  const item = (id: number, name: string, category: string) => ({
    id, ingredient_id: id, ingredient_name: name, category, quantity: 1, unit: 'unit',
    is_purchased: false, week_start_date: week,
  });
  const price = (id: number, name: string, extra: Record<string, unknown>) => ({
    id, name, product: null, size: null, price: 2, regular_price: null, ...extra,
  });
  const headings = () => screen.getAllByRole('heading', { level: 2 }).map((h) => h.firstChild?.textContent);

  beforeEach(() => {
    vi.clearAllMocks();
    forgetPending();
    localStorage.clear();
    mocks.getCombined.mockResolvedValue({ data: [] });
    mocks.plannerStatus.mockResolvedValue({ data: { budget: null } });
    mocks.getIngredientCombos.mockResolvedValue({ data: [] });
    mocks.getList.mockResolvedValue({
      data: [item(1, 'Rice', 'Grains & Pasta'), item(2, 'Beans', 'Canned Goods'), item(3, 'Lemons', 'Produce'), item(4, 'Eggs', 'Dairy')],
    });
    mocks.estimate = {
      store: { locationId: '1', name: "Smith's" },
      total: 8,
      items: [
        price(1, 'Rice', { aisle: 'Aisle 10' }),
        price(2, 'Beans', { aisle: 'Aisle 2' }),
        price(3, 'Lemons', { aisle: null }),
        price(4, 'Eggs', { price: 3.49, source: 'receipt', store_name: 'Costco' }),
      ],
    };
    mocks.getAisleOrder.mockResolvedValue({ data: { store_name: "Smith's", aisle_order: [] } });
  });
  afterEach(() => { mocks.estimate = null; });

  it('shows aisle pills and receipt prices in the category view without asking for an aisle order', async () => {
    render(<MemoryRouter><GroceryList /></MemoryRouter>);
    await screen.findByText('Rice');
    expect(await screen.findByText('Aisle 10')).toHaveClass(/aislePill/);
    expect(screen.getByText(/~\$3\.49/)).toHaveTextContent("~$3.49 · Costco");
    expect(mocks.getAisleOrder).not.toHaveBeenCalled();
  });

  it('groups by aisle in natural order, then category fallbacks, and remembers the choice', async () => {
    render(<MemoryRouter><GroceryList /></MemoryRouter>);
    await screen.findByText('Rice');
    fireEvent.click(screen.getByRole('button', { name: 'By Aisle' }));
    await waitFor(() => expect(mocks.getAisleOrder).toHaveBeenCalledWith("Smith's"));
    await waitFor(() => expect(headings().slice(0, 4)).toEqual(['Aisle 2', 'Aisle 10', 'Dairy', 'Produce']));
    expect(screen.getByRole('button', { name: 'By Aisle' })).toHaveAttribute('aria-pressed', 'true');
    expect(localStorage.getItem('simmer.groceryGroupBy')).toBe('aisle');
  });

  it('follows the saved order and saves a new one from the reorder dialog', async () => {
    mocks.getAisleOrder.mockResolvedValue({ data: { store_name: "Smith's", aisle_order: ['Produce', 'Bakery'] } });
    mocks.saveAisleOrder.mockImplementation((_store: string, order: string[]) =>
      Promise.resolve({ data: { store_name: "Smith's", aisle_order: order } }));
    localStorage.setItem('simmer.groceryGroupBy', 'aisle');
    render(<MemoryRouter><GroceryList /></MemoryRouter>);
    await screen.findByText('Rice');
    await waitFor(() => expect(headings().slice(0, 4)).toEqual(['Produce', 'Aisle 2', 'Aisle 10', 'Dairy']));

    fireEvent.click(screen.getByRole('button', { name: 'Reorder aisles' }));
    const dialog = screen.getByRole('dialog', { name: 'Reorder aisles' });
    expect(within(dialog).getByRole('button', { name: 'Move Produce up' })).toBeDisabled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Move Dairy up' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save order' }));

    // Aisles not on this week's list keep their saved place at the end.
    await waitFor(() => expect(mocks.saveAisleOrder).toHaveBeenCalledWith(
      "Smith's", ['Produce', 'Aisle 2', 'Dairy', 'Aisle 10', 'Bakery'],
    ));
    await waitFor(() => expect(headings().slice(0, 4)).toEqual(['Produce', 'Aisle 2', 'Dairy', 'Aisle 10']));
    expect(screen.queryByRole('dialog', { name: 'Reorder aisles' })).not.toBeInTheDocument();
  });
});
