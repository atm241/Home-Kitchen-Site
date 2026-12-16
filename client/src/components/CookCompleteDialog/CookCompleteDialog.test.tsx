import type { ComponentProps } from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import CookCompleteDialog from './CookCompleteDialog';

const mocks = vi.hoisted(() => ({
  previewDeduction: vi.fn(),
  log: vi.fn(),
}));

vi.mock('../../services/api', () => ({
  cookHistoryApi: { previewDeduction: mocks.previewDeduction, log: mocks.log },
  errorMessage: (_: unknown, fallback: string) => fallback,
}));

const lot = (pantry_id: number, name: string, extra: object = {}) => ({
  pantry_id,
  ingredient_name: name,
  storage_location: 'fridge',
  quantity: 1.5,
  unit: 'lb',
  is_staple: false,
  expiration_date: null,
  ...extra,
});

const preview = {
  recipe_id: 3,
  recipe_name: 'Chicken Tacos',
  recipe_servings: 4,
  servings_cooked: 4,
  items: [
    {
      ingredient_id: 1, ingredient_name: 'Chicken', required_quantity: 1, required_unit: 'lb',
      matched_lot: lot(11, 'Chicken'), suggested_deduct: 1, deduct_unit: 'lb',
      selected_by_default: true, convertible: true,
    },
    {
      ingredient_id: 2, ingredient_name: 'Tortillas', required_quantity: 8, required_unit: 'count',
      matched_lot: lot(12, 'Tortillas', { storage_location: 'freezer', quantity: 10, unit: 'count' }),
      suggested_deduct: 8, deduct_unit: 'count', selected_by_default: true, convertible: true,
    },
    {
      ingredient_id: 3, ingredient_name: 'Salt', required_quantity: 1, required_unit: 'tsp',
      matched_lot: lot(13, 'Salt', { storage_location: 'pantry', quantity: 1, unit: 'container', is_staple: true }),
      suggested_deduct: null, deduct_unit: null, selected_by_default: false, convertible: false,
    },
    {
      ingredient_id: 4, ingredient_name: 'Cilantro', required_quantity: 1, required_unit: 'bunch',
      matched_lot: null, suggested_deduct: null, deduct_unit: null, selected_by_default: false, convertible: false,
    },
  ],
};

const recipe = { id: 3, name: 'Chicken Tacos' };

const renderDialog = (overrides: Partial<ComponentProps<typeof CookCompleteDialog>> = {}) => {
  const props = { recipe, servingsCooked: 4, onClose: vi.fn(), onLogged: vi.fn(), ...overrides };
  render(<CookCompleteDialog {...props} />);
  return props;
};

const rowFor = (name: string) => screen.getByText(name).closest('li') as HTMLElement;

describe('cook complete dialog', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.previewDeduction.mockResolvedValue({ data: preview });
    mocks.log.mockResolvedValue({ data: { id: 1 } });
  });

  it('lists matched pantry lots, pre-checking the ones that are not staples', async () => {
    renderDialog();
    expect(await screen.findByText('Chicken')).toBeInTheDocument();
    expect(mocks.previewDeduction).toHaveBeenCalledWith(3, 4);

    expect(within(rowFor('Chicken')).getByRole('checkbox')).toBeChecked();
    expect(within(rowFor('Chicken')).getByText('Fridge')).toBeInTheDocument();
    expect(within(rowFor('Chicken')).getByText('1.5 lb on hand')).toBeInTheDocument();
    expect(screen.getByLabelText('Amount of Chicken used')).toHaveValue(1);

    expect(within(rowFor('Tortillas')).getByText('Freezer')).toBeInTheDocument();
    expect(within(rowFor('Salt')).getByRole('checkbox')).not.toBeChecked();
    // Ingredients with nothing in the pantry aren't listed.
    expect(screen.queryByText('Cilantro')).not.toBeInTheDocument();
  });

  it('logs the cook with deductions, a used-up lot and leftovers in one request', async () => {
    const props = renderDialog();
    await screen.findByText('Chicken');

    fireEvent.click(screen.getByRole('button', { name: 'Used all of Tortillas' }));
    expect(screen.getByRole('button', { name: 'Used all of Tortillas' })).toHaveAttribute('aria-pressed', 'true');
    expect(within(rowFor('Tortillas')).getByText('All of it')).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Amount of Chicken used'), { target: { value: '1.25' } });

    fireEvent.click(screen.getByLabelText('Save leftovers?'));
    expect(screen.getByText('2 servings')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'More leftover servings' }));
    fireEvent.click(screen.getByLabelText('Freezer'));

    fireEvent.click(screen.getByRole('button', { name: 'Confirm & Log Cook' }));
    await waitFor(() => expect(mocks.log).toHaveBeenCalledTimes(1));
    expect(mocks.log).toHaveBeenCalledWith({
      recipe_id: 3,
      recipe_name: 'Chicken Tacos',
      servings_cooked: 4,
      deductions: [
        { pantry_id: 11, deduct_quantity: 1.25 },
        { pantry_id: 12, remove_lot: true },
      ],
      leftover: { servings: 3, storage_location: 'freezer' },
    });
    await waitFor(() => expect(props.onLogged).toHaveBeenCalledWith(
      'Cook logged! 2 pantry items updated. 3 servings saved as leftovers.', 1, true
    ));
  });

  it('leaves unchecked lots alone', async () => {
    renderDialog();
    await screen.findByText('Chicken');
    fireEvent.click(within(rowFor('Chicken')).getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm & Log Cook' }));
    await waitFor(() => expect(mocks.log).toHaveBeenCalled());
    expect(mocks.log.mock.calls[0][0].deductions).toEqual([{ pantry_id: 12, deduct_quantity: 8 }]);
    expect(mocks.log.mock.calls[0][0]).not.toHaveProperty('leftover');
  });

  it('can log without touching the pantry', async () => {
    renderDialog();
    await screen.findByText('Chicken');
    fireEvent.click(screen.getByLabelText('Save leftovers?'));
    fireEvent.click(screen.getByRole('button', { name: 'Log without pantry changes' }));
    await waitFor(() =>
      expect(mocks.log).toHaveBeenCalledWith({ recipe_id: 3, recipe_name: 'Chicken Tacos', servings_cooked: 4 })
    );
  });

  it('still logs the cook when the pantry preview fails', async () => {
    mocks.previewDeduction.mockRejectedValue(new Error('offline'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const props = renderDialog({ servingsCooked: 2 });
    expect(await screen.findByText(/Couldn't check your pantry/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Confirm & Log Cook' }));
    await waitFor(() =>
      expect(mocks.log).toHaveBeenCalledWith({ recipe_id: 3, recipe_name: 'Chicken Tacos', servings_cooked: 2 })
    );
    await waitFor(() => expect(props.onLogged).toHaveBeenCalledWith('Cook logged!', 1, false));
  });

  it('keeps the dialog open with an error when logging fails', async () => {
    mocks.log.mockRejectedValue(new Error('500'));
    const props = renderDialog();
    await screen.findByText('Chicken');
    fireEvent.click(screen.getByRole('button', { name: 'Confirm & Log Cook' }));
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't log this cook");
    expect(props.onLogged).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Confirm & Log Cook' })).toBeEnabled();
  });
});
