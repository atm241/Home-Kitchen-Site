import React from 'react';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import Cookbook from './Cookbook';

const { recipesApi } = vi.hoisted(() => ({
  recipesApi: {
    getAll: vi.fn(),
    pantryMatch: vi.fn(),
    toggleFavorite: vi.fn(),
  },
}));

vi.mock('../../services/api', () => ({ recipesApi }));
vi.mock('../../context/AuthContext', () => ({
  useAuth: () => ({ user: { name: 'Taylor' } }),
}));

const renderCookbook = (initialEntry = '/') =>
  render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <Cookbook />
    </MemoryRouter>
  );

describe('Cookbook design variants', () => {
  beforeEach(() => {
    recipesApi.getAll.mockResolvedValue({ data: [] });
    recipesApi.pantryMatch.mockResolvedValue({ data: {} });
  });

  it('keeps the existing hero as the default', async () => {
    renderCookbook();

    expect(await screen.findByRole('heading', { name: 'What are we cooking?' })).toBeInTheDocument();
  });

  it('shows the alternate hero for variant b', async () => {
    renderCookbook('/?variant=b');

    expect(await screen.findByRole('heading', { name: 'Dinner, figured out.' })).toBeInTheDocument();
    expect(screen.getByText('Find something to make, or save a new recipe in seconds.')).toBeInTheDocument();
  });
});
