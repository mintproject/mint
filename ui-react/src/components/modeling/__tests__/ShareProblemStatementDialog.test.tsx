import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MockedResponse } from '@apollo/client/testing';
import userEvent from '@testing-library/user-event';

import { renderWithProviders, screen, waitFor } from '@/test/utils/render';
import {
  DeleteProblemStatementPermissionDocument,
  UpsertProblemStatementPermissionDocument,
} from '@/graphql/generated/modeling';
import type { Grant } from '@/lib/modeling/access';
import { ShareProblemStatementDialog } from '../ShareProblemStatementDialog';

let upserts: Record<string, unknown>[] = [];
let deletes: Record<string, unknown>[] = [];

const mutationMocks: MockedResponse[] = [
  {
    request: { query: UpsertProblemStatementPermissionDocument },
    variableMatcher: (vars) => {
      upserts.push(vars);
      return true;
    },
    result: {
      data: {
        insert_problem_statement_permission_one: { problem_statement_id: 'ps-1', user_id: 'x' },
      },
    },
    maxUsageCount: Number.POSITIVE_INFINITY,
  },
  {
    request: { query: DeleteProblemStatementPermissionDocument },
    variableMatcher: (vars) => {
      deletes.push(vars);
      return true;
    },
    result: {
      data: {
        delete_problem_statement_permission_by_pk: { problem_statement_id: 'ps-1', user_id: 'x' },
      },
    },
    maxUsageCount: Number.POSITIVE_INFINITY,
  },
];

const onChanged = vi.fn();

function renderDialog(grants: Grant[] = []) {
  return renderWithProviders(
    <ShareProblemStatementDialog
      open
      onOpenChange={() => {}}
      problemStatementId="ps-1"
      problemStatementName="Flood study"
      owner="testuser"
      grants={grants}
      onChanged={onChanged}
    />,
    { apolloMocks: mutationMocks },
  );
}

beforeEach(() => {
  upserts = [];
  deletes = [];
  onChanged.mockClear();
});

describe('ShareProblemStatementDialog', () => {
  it('lists the owner first and every named grant, but not the "*" row', () => {
    renderDialog([
      { user_id: '*', read: true, write: false },
      { user_id: 'alice', read: true, write: false },
      { user_id: 'bob', read: true, write: true },
    ]);

    const items = screen.getAllByRole('listitem');
    expect(items[0]).toHaveTextContent('testuser');
    expect(items[0]).toHaveTextContent('Owner');
    expect(items).toHaveLength(3);
    expect(screen.getByText('alice')).toBeInTheDocument();
    expect(screen.getByText('bob')).toBeInTheDocument();
    expect(screen.queryByText('*')).not.toBeInTheDocument();
  });

  it('says the field takes a TACC username', () => {
    renderDialog();
    expect(screen.getByLabelText('Add a person')).toHaveAccessibleDescription(
      /TACC username.*email address will not work/,
    );
  });

  it('shows the note about credentials and private data', () => {
    renderDialog();
    expect(
      screen.getByText(
        'People you share with run models with their own login, data access and stored credentials. Private pieces and private datasets are not shared.',
      ),
    ).toBeInTheDocument();
  });

  it('adds a person with View access, trimming the name', async () => {
    renderDialog();
    await userEvent.type(screen.getByLabelText('Add a person'), '  bob  ');
    await userEvent.click(screen.getByRole('button', { name: 'Add' }));

    await waitFor(() => expect(upserts).toHaveLength(1));
    expect(upserts[0]).toEqual({
      problemStatementId: 'ps-1',
      userId: 'bob',
      read: true,
      write: false,
    });
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
  });

  it('adds a person with Edit access', async () => {
    renderDialog();
    await userEvent.type(screen.getByLabelText('Add a person'), 'bob');
    await userEvent.click(screen.getByRole('combobox', { name: 'Access for the new person' }));
    await userEvent.click(await screen.findByRole('option', { name: 'Edit' }));
    await userEvent.click(screen.getByRole('button', { name: 'Add' }));

    await waitFor(() => expect(upserts).toHaveLength(1));
    expect(upserts[0]).toMatchObject({ userId: 'bob', read: true, write: true });
  });

  it('changes a person from View to Edit', async () => {
    renderDialog([{ user_id: 'alice', read: true, write: false }]);
    await userEvent.click(screen.getByRole('combobox', { name: 'Access for alice' }));
    await userEvent.click(await screen.findByRole('option', { name: 'Edit' }));

    await waitFor(() => expect(upserts).toHaveLength(1));
    expect(upserts[0]).toEqual({
      problemStatementId: 'ps-1',
      userId: 'alice',
      read: true,
      write: true,
    });
  });

  it('removes a person', async () => {
    renderDialog([{ user_id: 'alice', read: true, write: true }]);
    await userEvent.click(screen.getByRole('button', { name: 'Remove alice' }));

    await waitFor(() => expect(deletes).toHaveLength(1));
    expect(deletes[0]).toEqual({ problemStatementId: 'ps-1', userId: 'alice' });
    expect(upserts).toHaveLength(0);
  });

  it('turns "Anyone signed in can view" on as a "*" View grant', async () => {
    renderDialog();
    const toggle = screen.getByRole('switch', { name: 'Anyone signed in can view' });
    expect(toggle).toHaveAttribute('aria-checked', 'false');
    await userEvent.click(toggle);

    await waitFor(() => expect(upserts).toHaveLength(1));
    expect(upserts[0]).toEqual({
      problemStatementId: 'ps-1',
      userId: '*',
      read: true,
      write: false,
    });
  });

  it('turns "Anyone signed in can view" off by deleting the "*" row', async () => {
    renderDialog([{ user_id: '*', read: true, write: false }]);
    const toggle = screen.getByRole('switch', { name: 'Anyone signed in can view' });
    expect(toggle).toHaveAttribute('aria-checked', 'true');
    await userEvent.click(toggle);

    await waitFor(() => expect(deletes).toHaveLength(1));
    expect(deletes[0]).toEqual({ problemStatementId: 'ps-1', userId: '*' });
  });

  it.each([
    ['an empty name', '', /enter a username/i],
    ['a blank name', '   ', /enter a username/i],
    ['"*"', '*', /not a username/i],
    ["the owner's own name", 'testuser', /own this problem statement/i],
    ['an email address', 'bob@example.org', /looks like an email address/i],
    ['a full name', 'Bob Smith', /no spaces/i],
    ['other symbols', 'bob/smith', /only letters, digits/i],
  ])('refuses %s and sends nothing', async (_label, typed, message) => {
    renderDialog();
    if (typed) await userEvent.type(screen.getByLabelText('Add a person'), typed);
    await userEvent.click(screen.getByRole('button', { name: 'Add' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(message);
    expect(upserts).toHaveLength(0);
    expect(deletes).toHaveLength(0);
    expect(onChanged).not.toHaveBeenCalled();
  });
});
