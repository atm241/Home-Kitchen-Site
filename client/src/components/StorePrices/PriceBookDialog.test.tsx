import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import PriceBookDialog from './PriceBookDialog';

const mocks = vi.hoisted(() => ({ priceHistory: vi.fn() }));

vi.mock('../../services/api', () => ({
  storesApi: { priceHistory: mocks.priceHistory },
  errorMessage: (_: unknown, fallback: string) => fallback,
}));

const eggs = {
  ingredient_key: 'eggs',
  ingredient_name: 'Eggs',
  latest_price: 4.29,
  latest_store: "Smith's",
  latest_on: '2026-12-05',
  best_price: 3.49,
  best_store: 'Costco',
  observations: [
    { store_name: "Smith's", price: 4.29, unit: 'dozen', package_size: null, observed_on: '2026-12-05' },
    { store_name: 'Costco', price: 3.49, unit: null, package_size: '24 ct', observed_on: '2026-11-20' },
  ],
};

const milk = {
  ingredient_key: 'milk',
  ingredient_name: 'Milk',
  latest_price: 2.99,
  latest_store: 'Costco',
  latest_on: '2026-12-01',
  best_price: 2.99,
  best_store: 'Costco',
  observations: [{ store_name: 'Costco', price: 2.99, unit: 'gallon', package_size: null, observed_on: '2026-12-01' }],
};

describe('price book', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('explains how the book fills up when nothing is recorded yet', async () => {
    mocks.priceHistory.mockResolvedValue({ data: [] });
    render(<PriceBookDialog onClose={() => {}} />);
    expect(await screen.findByText('Your price book is empty.')).toBeInTheDocument();
    expect(screen.getByText(/Scan a grocery receipt/)).toBeInTheDocument();
    expect(screen.queryByLabelText('Search the price book')).not.toBeInTheDocument();
    expect(mocks.priceHistory).toHaveBeenCalledWith(undefined);
  });

  it('shows the best store against the latest one, and a single figure when they agree', async () => {
    mocks.priceHistory.mockResolvedValue({ data: [eggs, milk] });
    render(<PriceBookDialog onClose={() => {}} />);
    expect(await screen.findByText('Best: $3.49 at Costco')).toBeInTheDocument();
    expect(screen.getByText("Last: $4.29 at Smith's")).toBeInTheDocument();
    expect(screen.getByText('$2.99')).toBeInTheDocument();
    expect(screen.getByText(/2 prices · 2 stores/)).toBeInTheDocument();

    // Expanding an item lists every price recorded for it.
    fireEvent.click(screen.getByRole('button', { name: /Eggs/ }));
    expect(screen.getByRole('button', { name: /Eggs/ })).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('24 ct')).toBeInTheDocument();
  });

  it('searches the household’s prices', async () => {
    mocks.priceHistory.mockResolvedValue({ data: [eggs, milk] });
    render(<PriceBookDialog onClose={() => {}} />);
    await screen.findByText('Eggs');

    mocks.priceHistory.mockResolvedValue({ data: [] });
    fireEvent.change(screen.getByLabelText('Search the price book'), { target: { value: 'saffron' } });
    expect(await screen.findByText('No prices recorded for “saffron” yet.')).toBeInTheDocument();
    expect(mocks.priceHistory).toHaveBeenLastCalledWith('saffron');
    // A search with no matches isn't an empty book: the search box stays.
    expect(screen.getByLabelText('Search the price book')).toBeInTheDocument();
  });

  it('closes on Escape', async () => {
    mocks.priceHistory.mockResolvedValue({ data: [] });
    const onClose = vi.fn();
    render(<PriceBookDialog onClose={onClose} />);
    await waitFor(() => expect(mocks.priceHistory).toHaveBeenCalled());
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalled();
  });
});
