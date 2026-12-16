import { AxiosError, InternalAxiosRequestConfig } from 'axios';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ArchiveImportResult } from '../../services/api';
import AccountDialog from '../../components/Account/AccountDialog';
import Import from './Import';
import { MAX_ARCHIVE_BYTES } from './ArchiveImportSection';

const mocks = vi.hoisted(() => ({
  importArchive: vi.fn(),
  importBulk: vi.fn(),
  importFromUrl: vi.fn(),
  householdMembers: vi.fn(),
}));

vi.mock('../../services/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/api')>();
  return {
    ...actual,
    recipesApi: {
      ...actual.recipesApi,
      importArchive: mocks.importArchive,
      importBulk: mocks.importBulk,
      importFromUrl: mocks.importFromUrl,
    },
    authApi: {
      ...actual.authApi,
      householdMembers: mocks.householdMembers,
    },
  };
});

vi.mock('../../context/AuthContext', () => ({
  useAuth: () => ({
    user: { id: 1, email: 'cook@example.com', name: 'Cook' },
    logout: vi.fn(),
  }),
}));

vi.mock('../../components/Account/PushAlertsSection', () => ({
  default: () => null,
}));

const CurrentLocation = () => {
  const location = useLocation();
  return <output data-testid="location">{`${location.pathname}${location.hash}`}</output>;
};

describe('Import page — cookbook archive migration', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.householdMembers.mockResolvedValue({ data: [] });
  });

  it('submits a selected archive as base64 with chosen format and renders imported links and skipped counts', async () => {
    let resolveRequest!: (value: { data: ArchiveImportResult }) => void;
    mocks.importArchive.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveRequest = resolve;
        })
    );

    render(
      <MemoryRouter initialEntries={['/import']}>
        <Import />
      </MemoryRouter>
    );

    expect(screen.getByRole('heading', { name: 'Migrate from another app' })).toBeInTheDocument();
    expect(
      screen.getByText('Import your cookbook from Paprika, Mealie, or Tandoor in one step.')
    ).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Format'), { target: { value: 'paprika' } });

    const payload = '{"name":"Lemon Pasta"}';
    const file = new File([payload], 'my-cookbook.paprikarecipes', {
      type: 'application/octet-stream',
    });

    const fileInput = screen.getByLabelText('Export file') as HTMLInputElement;
    expect(fileInput.accept).toBe('.paprikarecipes,.paprikarecipe,.zip,.json');
    fireEvent.change(fileInput, { target: { files: [file] } });

    const submitButton = screen.getByRole('button', { name: 'Import cookbook' });
    expect(submitButton).toBeEnabled();
    fireEvent.click(submitButton);

    expect(await screen.findByRole('button', { name: 'Importing cookbook...' })).toBeDisabled();

    await waitFor(() => {
      expect(mocks.importArchive).toHaveBeenCalledWith({
        format: 'paprika',
        filename: 'my-cookbook.paprikarecipes',
        data_base64: btoa(payload),
      });
    });

    resolveRequest({
      data: {
        format: 'paprika',
        imported: 2,
        skipped: 1,
        failed: 1,
        recipes: [
          { id: 42, name: 'Lemon Pasta', status: 'imported' },
          { id: 43, name: 'Garlic Soup', status: 'imported' },
          { name: 'Classic Chili', status: 'skipped' },
          { name: 'Broken Entry', status: 'failed', error: 'Missing ingredients' },
        ],
      },
    });

    expect(
      await screen.findByText('Imported 2 · Skipped 1 duplicate · 1 failed')
    ).toBeInTheDocument();
    expect(screen.getByText('Paprika')).toBeInTheDocument();

    const lemonLink = screen.getByRole('link', { name: 'Lemon Pasta' });
    expect(lemonLink).toHaveAttribute('href', '/recipes/42');
    const soupLink = screen.getByRole('link', { name: 'Garlic Soup' });
    expect(soupLink).toHaveAttribute('href', '/recipes/43');

    expect(screen.getByText('Classic Chili')).toBeInTheDocument();
    expect(screen.getByText('Skipped duplicate')).toBeInTheDocument();
    expect(screen.getByText('Broken Entry')).toBeInTheDocument();
    expect(screen.getByText('Missing ingredients')).toBeInTheDocument();
  });

  it('submits a .json file with auto format by default', async () => {
    const jsonContent = JSON.stringify({ name: 'Tacos' });
    mocks.importArchive.mockResolvedValue({
      data: {
        format: 'mealie',
        imported: 1,
        skipped: 2,
        failed: 0,
        recipes: [
          { id: 10, name: 'Tacos', status: 'imported' },
          { name: 'Salsa', status: 'skipped' },
          { name: 'Guacamole', status: 'skipped' },
        ],
      },
    });

    render(
      <MemoryRouter initialEntries={['/import']}>
        <Import />
      </MemoryRouter>
    );

    const file = new File([jsonContent], 'mealie-export.json', { type: 'application/json' });
    fireEvent.change(screen.getByLabelText('Export file'), { target: { files: [file] } });
    fireEvent.click(screen.getByRole('button', { name: 'Import cookbook' }));

    await waitFor(() => {
      expect(mocks.importArchive).toHaveBeenCalledWith({
        format: 'auto',
        filename: 'mealie-export.json',
        data_base64: btoa(jsonContent),
      });
    });

    expect(
      await screen.findByText('Imported 1 · Skipped 2 duplicates · 0 failed')
    ).toBeInTheDocument();
    expect(screen.getByText('Mealie')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Tacos' })).toHaveAttribute('href', '/recipes/10');
  });

  it('rejects files larger than 15 MB with a clear error message without calling the API', () => {
    render(
      <MemoryRouter initialEntries={['/import']}>
        <Import />
      </MemoryRouter>
    );

    const oversizedFile = new File(['x'], 'huge.paprikarecipes', {
      type: 'application/octet-stream',
    });
    Object.defineProperty(oversizedFile, 'size', { value: MAX_ARCHIVE_BYTES + 1 });

    fireEvent.change(screen.getByLabelText('Export file'), {
      target: { files: [oversizedFile] },
    });

    expect(screen.getByRole('alert')).toHaveTextContent(/15 MB/i);
    expect(screen.getByRole('button', { name: 'Import cookbook' })).toBeDisabled();
    expect(mocks.importArchive).not.toHaveBeenCalled();
  });

  it('displays server error messages cleanly when import fails', async () => {
    const config = {} as InternalAxiosRequestConfig;
    const serverError = new AxiosError(
      'Request failed',
      '400',
      config,
      null,
      {
        status: 400,
        statusText: 'Bad Request',
        data: { error: 'Unsupported or corrupted cookbook archive.' },
        headers: {},
        config,
      }
    );
    mocks.importArchive.mockRejectedValue(serverError);

    render(
      <MemoryRouter initialEntries={['/import']}>
        <Import />
      </MemoryRouter>
    );

    const file = new File(['not-valid'], 'broken.zip', { type: 'application/zip' });
    fireEvent.change(screen.getByLabelText('Export file'), { target: { files: [file] } });
    fireEvent.click(screen.getByRole('button', { name: 'Import cookbook' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Unsupported or corrupted cookbook archive.'
    );
  });

  it('navigates from AccountDialog to /import#migrate and closes the dialog', async () => {
    const onClose = vi.fn();
    render(
      <MemoryRouter initialEntries={['/']}>
        <AccountDialog onClose={onClose} />
        <CurrentLocation />
      </MemoryRouter>
    );

    fireEvent.click(
      screen.getByRole('button', { name: 'Import from Paprika, Mealie, or Tandoor' })
    );

    expect(onClose).toHaveBeenCalledTimes(1);
    await waitFor(() => {
      expect(screen.getByTestId('location')).toHaveTextContent('/import#migrate');
    });
  });
});
