import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';

vi.mock('@/lib/auth/token-store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/token-store')>()),
  getAccessToken: () => 'tok',
}));

import { renderWithProviders } from '@/test/utils/render';
import { PieceOwnerCredentials } from '../PieceOwnerCredentials';

const TOKEN = 'github_pat_SENTINELtoken0123456789abcdef';

interface Row {
  name: string;
  repository: string;
  fields: string[];
  expires_at?: string | null;
  expires_in_days?: number | null;
  expiry_warning?: string | null;
  active_runs?: number;
  issued?: Array<{ run_id: string; at: string; version: number }>;
  issued_count?: number;
}

function stub(opts: { rows?: Row[]; putStatus?: number; putCode?: string } = {}) {
  const rows = opts.rows ?? [];
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    const json = (status: number, body: unknown) => ({
      ok: status < 400,
      status,
      json: async () => body,
    });
    if (init?.method === 'PUT') {
      return opts.putStatus && opts.putStatus >= 400
        ? json(opts.putStatus, { detail: { code: opts.putCode, message: TOKEN } })
        : json(200, rows[0] ?? {});
    }
    if (init?.method === 'DELETE') return json(200, {});
    if (/piece-secrets\/.+\/.+\/.+/.test(url)) return json(200, rows[0]);
    return json(200, rows);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

beforeEach(() => {
  window.__MINT_CONFIG__ = { ENSEMBLE_MANAGER_API: 'http://em/v1' } as never;
  localStorage.clear();
});
afterEach(() => {
  vi.unstubAllGlobals();
  delete (window as { __MINT_CONFIG__?: unknown }).__MINT_CONFIG__;
});

const row: Row = {
  name: 'github_read',
  repository: 'acme/private-lib',
  fields: ['token'],
  expires_at: '2027-01-01T00:00:00Z',
  active_runs: 2,
};
const puts = (m: ReturnType<typeof stub>) =>
  m.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === 'PUT');

describe('PieceOwnerCredentials', () => {
  it('lists a credential with its repository, expiry and run count, and never a value', async () => {
    stub({ rows: [row] });
    renderWithProviders(<PieceOwnerCredentials />);
    const card = await screen.findByTestId('piece-credential-acme/private-lib/github_read');
    expect(card).toHaveTextContent('acme/private-lib');
    expect(card).toHaveTextContent('Runs using it now: 2');
    expect(document.body.textContent).not.toContain('SENTINEL');
  });

  it('warns the owner when the token is close to expiring', async () => {
    stub({
      rows: [{ ...row, expiry_warning: 'expires_soon', expires_in_days: 5 }],
    });
    renderWithProviders(<PieceOwnerCredentials />);
    expect(
      await screen.findByTestId('piece-credential-warning-acme/private-lib/github_read'),
    ).toHaveTextContent('expires in 5 days');
  });

  it('shows use as counts, times and run ids only', async () => {
    stub({
      rows: [
        {
          ...row,
          issued_count: 1,
          issued: [{ run_id: 'ue_1', at: '2026-12-01T10:00:00Z', version: 1 }],
        },
      ],
    });
    renderWithProviders(<PieceOwnerCredentials />);
    await screen.findByTestId('piece-credential-acme/private-lib/github_read');
    fireEvent.click(screen.getByRole('button', { name: 'Show use' }));
    const use = await screen.findByTestId('piece-credential-use-acme/private-lib/github_read');
    expect(use).toHaveTextContent('run ue_1');
  });

  it('will not save until the read-only confirmation and the acknowledgement are ticked', async () => {
    const fetchMock = stub();
    renderWithProviders(<PieceOwnerCredentials />);
    fireEvent.click(
      await screen.findByRole('button', { name: 'Provide a credential for a piece' }),
    );
    fireEvent.change(screen.getByLabelText('Repository (owner/name)'), {
      target: { value: 'https://github.com/acme/private-lib' },
    });
    fireEvent.change(screen.getByLabelText('GitHub token'), { target: { value: TOKEN } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText(/Confirm that the token is fine-grained/)).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText(/fine-grained, read-only on contents/));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(
      await screen.findByText(/Acknowledge that anyone who runs your approved pieces/),
    ).toBeInTheDocument();
    expect(puts(fetchMock)).toHaveLength(0);
    fireEvent.click(screen.getByLabelText(/I understand that anyone who runs my approved/));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(puts(fetchMock)).toHaveLength(1));
    const [url, init] = puts(fetchMock)[0] as unknown as [string, RequestInit];
    expect(url).toBe('http://em/v1/piece-secrets/acme/private-lib/github_read');
    expect(JSON.parse(String(init.body))).toEqual({
      fields: { token: TOKEN },
      read_only_confirmed: true,
      acknowledged: true,
    });
    // The typed token is gone from the page once saved.
    await screen.findByText(/was saved/);
    expect(document.body.innerHTML).not.toContain('SENTINEL');
  });

  it('shows a refusal as a sentence and does not echo the token', async () => {
    stub({ putStatus: 422, putCode: 'PIECE_OWNER_TOKEN_REJECTED' });
    renderWithProviders(<PieceOwnerCredentials prefillRepository="acme/private-lib" />);
    await screen.findByRole('form', { name: 'Add piece credential' });
    fireEvent.change(screen.getByLabelText('GitHub token'), { target: { value: TOKEN } });
    fireEvent.click(screen.getByLabelText(/fine-grained, read-only on contents/));
    fireEvent.click(screen.getByLabelText(/I understand that anyone who runs my approved/));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText(/did not accept the token/)).toBeInTheDocument();
    expect(document.body.textContent).not.toContain('SENTINEL');
  });

  it('replaces without asking for the acknowledgement again', async () => {
    const fetchMock = stub({ rows: [row] });
    renderWithProviders(<PieceOwnerCredentials />);
    await screen.findByTestId('piece-credential-acme/private-lib/github_read');
    fireEvent.click(screen.getByRole('button', { name: 'Replace' }));
    expect(screen.queryByLabelText(/I understand that anyone who runs my approved/)).toBeNull();
    fireEvent.change(screen.getByLabelText('GitHub token'), { target: { value: TOKEN } });
    fireEvent.click(screen.getByLabelText(/fine-grained, read-only on contents/));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(puts(fetchMock)).toHaveLength(1));
  });

  it('revokes only after a warning, with the revoke option, and says what happens', async () => {
    const fetchMock = stub({ rows: [row] });
    renderWithProviders(<PieceOwnerCredentials />);
    await screen.findByTestId('piece-credential-acme/private-lib/github_read');
    fireEvent.click(screen.getByRole('button', { name: 'Revoke' }));
    expect(await screen.findByText(/Those runs will fail/)).toBeInTheDocument();
    const deletes = () =>
      fetchMock.mock.calls.filter(
        ([, init]) => (init as RequestInit | undefined)?.method === 'DELETE',
      );
    expect(deletes()).toHaveLength(0);
    const dialog = screen.getByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Revoke' }));
    await waitFor(() => expect(deletes()).toHaveLength(1));
    expect(String(deletes()[0]![0])).toBe(
      'http://em/v1/piece-secrets/acme/private-lib/github_read?revoke=true',
    );
    expect(await screen.findByText(/was revoked/)).toBeInTheDocument();
  });

  it('tells the owner that anyone who runs the pieces could obtain the token', async () => {
    stub();
    renderWithProviders(<PieceOwnerCredentials />);
    expect(await screen.findByText(/could obtain it/)).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/never see/i);
  });
});
