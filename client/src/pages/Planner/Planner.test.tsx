import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import Planner from './Planner';

const mocks = vi.hoisted(() => ({
  status: vi.fn(),
  generate: vi.fn(),
  addStaplesPack: vi.fn(),
  commit: vi.fn(),
}));

vi.mock('../../services/api', () => ({
  plannerApi: { status: mocks.status, generate: mocks.generate, commit: mocks.commit },
  recipesApi: { addStaplesPack: mocks.addStaplesPack, getAll: vi.fn().mockResolvedValue({ data: [] }) },
  errorMessage: (_err: unknown, fallback: string) => fallback,
}));

const preferences = {
  start_date: '2026-12-01', period_days: 7, daily_calories: 2000, protein_goal: null, fiber_goal: null,
  carbs_limit: null, fat_limit: null, meal_slots: ['breakfast', 'dinner'], servings: 2, budget_amount: 50,
};

const summary = {
  days: [], avg_calories: 0, avg_protein: 0, avg_fiber: 0, calorie_target: null, days_on_target: 0,
  planned_days: 0, items_to_buy: 0, distinct_recipes: 0, estimated_grocery_cost: 0,
  priced_ingredients: 0, unpriced_ingredients: 0,
  used_goals: { calories: null, protein: null, fiber: null, carbs: null, fat: null },
};

describe('planner budget staples offer', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.scrollTo = vi.fn() as unknown as typeof window.scrollTo;
    mocks.status.mockResolvedValue({ data: { saved: true, preferences, recipe_count: 3, budget: null } });
    mocks.generate
      .mockResolvedValueOnce({ data: { meals: [], recipes: {}, summary, warnings: ['Groceries come to about $90, over your $50 budget.'], suggest_staples: true } })
      .mockResolvedValue({ data: { meals: [], recipes: {}, summary, warnings: [], suggest_staples: false } });
    mocks.addStaplesPack.mockResolvedValue({ data: { added: 14, skipped: 0, recipe_ids: [] } });
  });

  it('adds the staples and plans again', async () => {
    render(<MemoryRouter><Planner /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: /Build my/ }));

    fireEvent.click(await screen.findByRole('button', { name: 'Add budget staples' }));

    await waitFor(() => expect(mocks.addStaplesPack).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(mocks.generate).toHaveBeenCalledTimes(2));
    expect(await screen.findByText(/Added 14 budget staple recipes/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add budget staples' })).not.toBeInTheDocument();
  });
});

describe('planner waste and savings', () => {
  const recipe = {
    id: 7, name: 'Spinach Frittata', category: 'breakfast', image_url: null, calories: 420, protein: 24, fiber: 3,
    total_time: 20, is_favorite: false, pantry_share: 0.6, estimated_cost: 6.5, priced_ingredients: 5, unpriced_ingredients: 0,
  };
  const meal = {
    date: '2026-12-01', slot: 'breakfast', recipe_id: 7, servings: 2,
    reasons: ['Uses expiring spinach', 'Shares cilantro'],
  };

  beforeEach(() => {
    vi.clearAllMocks();
    window.scrollTo = vi.fn() as unknown as typeof window.scrollTo;
    mocks.status.mockResolvedValue({ data: { saved: true, preferences, recipe_count: 10, budget: null } });
    mocks.generate.mockResolvedValue({
      data: {
        meals: [meal],
        recipes: { 7: recipe },
        summary: {
          ...summary,
          priced_ingredients: 5,
          estimated_grocery_cost: 42,
          expiring_items_used: ['spinach', 'cilantro', 'yogurt', 'kale', 'basil'],
          shared_perishables: ['cilantro', 'lime', 'scallions'],
          pantry_savings_estimate: 18.4,
          price_source: 'receipt',
        },
        warnings: [],
        suggest_staples: false,
      },
    });
    mocks.commit.mockResolvedValue({ data: { created: 1 } });
  });

  const buildPlan = async () => {
    render(<MemoryRouter><Planner /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: /Build my/ }));
    await screen.findByText('Spinach Frittata');
  };

  it('shows expiring items rescued, shared perishables, and pantry savings', async () => {
    await buildPlan();
    const strip = screen.getByRole('list', { name: 'Waste and savings' });
    expect(strip).toHaveTextContent('Uses expiring: spinach, cilantro, yogurt +2 more');
    expect(strip).toHaveTextContent('Shared fresh items: 3');
    expect(screen.getByText('Shared fresh items: 3').closest('li')).toHaveAttribute('title', 'cilantro, lime, scallions');
    expect(strip).toHaveTextContent('~$18 saved from pantry');
    expect(screen.getByText(/Package-based estimate from your receipts/)).toBeInTheDocument();
  });

  it('renders reason pills on meal cards and keeps them out of the saved plan', async () => {
    await buildPlan();
    expect(screen.getByText('Uses expiring spinach')).toBeInTheDocument();
    expect(screen.getByText('Shares cilantro')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Save 1 meals/ }));
    await waitFor(() => expect(mocks.commit).toHaveBeenCalledTimes(1));
    const sent = mocks.commit.mock.calls[0][0].meals;
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ date: '2026-12-01', slot: 'breakfast', recipe_id: 7 });
    expect(sent[0]).not.toHaveProperty('reasons');
  });

  it('hides the strip when nothing is rescued', async () => {
    mocks.generate.mockResolvedValue({
      data: { meals: [{ ...meal, reasons: undefined }], recipes: { 7: recipe }, summary, warnings: [], suggest_staples: false },
    });
    await buildPlan();
    expect(screen.queryByRole('list', { name: 'Waste and savings' })).not.toBeInTheDocument();
    expect(screen.queryByText('Uses expiring spinach')).not.toBeInTheDocument();
  });
});
