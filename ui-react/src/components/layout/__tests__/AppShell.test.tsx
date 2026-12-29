import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Link, MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AppShell } from '../AppShell';

vi.mock('@/lib/auth/useAuth', () => ({
  useAuth: () => ({
    isAuthenticated: false,
    user: null,
    login: vi.fn(),
    logout: vi.fn(),
  }),
}));

afterEach(() => {
  delete (window as { __MINT_CONFIG__?: unknown }).__MINT_CONFIG__;
});

describe('AppShell', () => {
  it('renders children inside main area', () => {
    render(
      <MemoryRouter>
        <AppShell>
          <div data-testid="content">Hello</div>
        </AppShell>
      </MemoryRouter>,
    );
    expect(screen.getByTestId('content')).toBeInTheDocument();
  });

  it('renders the header and sidebar', () => {
    render(
      <MemoryRouter>
        <AppShell>
          <span />
        </AppShell>
      </MemoryRouter>,
    );
    expect(screen.getByText('DYNAMO Model Catalog')).toBeInTheDocument();
    expect(screen.getByRole('navigation')).toBeInTheDocument();
  });

  it('collapses the sidebar when the menu button is clicked', async () => {
    render(
      <MemoryRouter>
        <AppShell>
          <span />
        </AppShell>
      </MemoryRouter>,
    );
    const sidebar = screen.getByRole('complementary');
    expect(sidebar).toHaveClass('w-60');

    const menuBtn = screen.getByRole('button', { name: /collapse sidebar/i });
    await userEvent.click(menuBtn);

    expect(sidebar).toHaveClass('w-14');
  });

  it('shows the branding strip and the footer under BRANDING=tacc', () => {
    window.__MINT_CONFIG__ = { BRANDING: 'tacc' } as never;
    render(
      <MemoryRouter>
        <AppShell>
          <span />
        </AppShell>
      </MemoryRouter>,
    );
    expect(screen.getByTestId('branding-strip')).toBeInTheDocument();
    expect(screen.getByAltText('TACC Logo')).toBeInTheDocument();
    expect(screen.getByRole('contentinfo')).toBeInTheDocument();
  });

  it('keeps the footer but drops the strip under BRANDING=none', () => {
    window.__MINT_CONFIG__ = { BRANDING: 'none' } as never;
    render(
      <MemoryRouter>
        <AppShell>
          <span />
        </AppShell>
      </MemoryRouter>,
    );
    expect(screen.queryByTestId('branding-strip')).not.toBeInTheDocument();
    expect(screen.getByRole('contentinfo')).toBeInTheDocument();
  });

  it('drops the strip when the key is absent', () => {
    render(
      <MemoryRouter>
        <AppShell>
          <span />
        </AppShell>
      </MemoryRouter>,
    );
    expect(screen.queryByTestId('branding-strip')).not.toBeInTheDocument();
  });

  it('starts as the icon strip on a problem statement, and the menu button still opens it', async () => {
    render(
      <MemoryRouter initialEntries={['/modeling/problem-statement/ps1']}>
        <AppShell>
          <Link to="/models">away</Link>
        </AppShell>
      </MemoryRouter>,
    );
    const sidebar = screen.getByRole('complementary');
    expect(sidebar).toHaveClass('w-14');
    await userEvent.click(screen.getByRole('button', { name: /expand sidebar/i }));
    expect(sidebar).toHaveClass('w-60');
  });

  it('keeps the choice made elsewhere when the person leaves the problem statement', async () => {
    render(
      <MemoryRouter initialEntries={['/modeling/thread/t1']}>
        <AppShell>
          <Link to="/models">away</Link>
        </AppShell>
      </MemoryRouter>,
    );
    const sidebar = screen.getByRole('complementary');
    expect(sidebar).toHaveClass('w-14');
    await userEvent.click(screen.getByRole('link', { name: 'away' }));
    expect(sidebar).toHaveClass('w-60');
  });
});
