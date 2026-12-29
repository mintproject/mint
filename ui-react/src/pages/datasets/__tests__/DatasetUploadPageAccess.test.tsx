import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setMintConfig } from '@/test/utils/mint-config';
import { renderWithProviders } from '@/test/utils/render';

import { DatasetUploadPage } from '../DatasetUploadPage';

const CKAN = 'https://ckan.example.org';

vi.mock('@/components/datasets/DatasetSpatialMap', () => ({
  DatasetSpatialMap: () => <div />,
}));

let orgs: Array<{ id: string; name: string; title: string }> = [];

beforeEach(() => {
  orgs = [];
  localStorage.setItem('mint.access_token', 'USER-TOKEN');
  setMintConfig({ AUTH_PROVIDER: 'tapis', DATA_CATALOG_API: CKAN });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      const u = String(url);
      const result = u.includes('organization_list_for_user') ? orgs : [];
      return { ok: true, status: 200, json: async () => ({ success: true, result }) };
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

describe('DatasetUploadPage organisation access', () => {
  it('tells a user in no organisation who to ask, and picks up access on Check again', async () => {
    renderWithProviders(<DatasetUploadPage />);
    const notice = await screen.findByTestId('upload-access');
    expect(notice).toHaveTextContent('You cannot upload to the catalog yet');
    expect(notice).toHaveTextContent('Ask dso@tacc.utexas.edu to add you as an editor');
    expect(notice).toHaveTextContent('Your username is testuser.');
    expect(within(notice).getByRole('link', { name: 'Email dso@tacc.utexas.edu' })).toHaveAttribute(
      'href',
      expect.stringContaining('mailto:dso@tacc.utexas.edu?subject='),
    );

    orgs = [{ id: 'org-1', name: 'a', title: 'Org A' }];
    await userEvent.click(within(notice).getByRole('button', { name: 'Check again' }));
    await waitFor(() => expect(screen.queryByTestId('upload-access')).not.toBeInTheDocument());
    expect(screen.getByLabelText('Organisation')).toHaveValue('org-1');
  });

  it('picks up access when the window regains focus', async () => {
    renderWithProviders(<DatasetUploadPage />);
    await screen.findByTestId('upload-access');
    orgs = [{ id: 'org-1', name: 'a', title: 'Org A' }];
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 20_000);
    window.dispatchEvent(new Event('focus'));
    await waitFor(() => expect(screen.queryByTestId('upload-access')).not.toBeInTheDocument());
    expect(screen.getByLabelText('Organisation')).toHaveValue('org-1');
  });

  it('keeps showing a fetch failure as before, not the access notice', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: false, status: 500, json: async () => ({}) })),
    );
    renderWithProviders(<DatasetUploadPage />);
    expect(await screen.findAllByText(/HTTP 500/)).not.toHaveLength(0);
    expect(screen.queryByTestId('upload-access')).not.toBeInTheDocument();
  });
});
