import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import Planner from './Planner';

const mocks = vi.hoisted(() => ({
  status: vi.fn(),
  generate: vi.fn(),
  addStaplesPack: vi.fn(),
}));

vi.mock('../../services/api', () => ({
  plannerApi: { status: mocks.status, generate: mocks.generate },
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
