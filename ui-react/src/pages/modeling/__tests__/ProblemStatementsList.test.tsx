/**
 * Tests for ProblemStatementsList — focus on region selection.
 *
 * Regression: creating a problem statement failed with a foreign-key
 * violation because the insert hardcoded region_id = 'DEFAULT', a region
 * that does not exist. The dialog must let the user pick a real region.
 */
import { describe, expect, it } from 'vitest';
import type { MockedResponse } from '@apollo/client/testing';
import userEvent from '@testing-library/user-event';

import { renderWithProviders, screen, waitFor, within } from '@/test/utils/render';
import { LIST_TOP_REGIONS } from '@/graphql/queries/regions';
import {
  ListProblemStatementsDocument,
  InsertProblemStatementDocument,
  InsertProblemStatementProvenanceDocument,
  InsertTaskDocument,
  InsertTaskProvenanceDocument,
  InsertThreadDocument,
  InsertThreadProvenanceDocument,
} from '@/graphql/generated/modeling';
import { ProblemStatementsList } from '../ProblemStatementsList';

const mockRegions = [
  { id: 'south_sudan', name: 'South Sudan', model_catalog_uri: null, geometries: [] },
  { id: 'ethiopia', name: 'Ethiopia', model_catalog_uri: null, geometries: [] },
];

const regionsMock: MockedResponse = {
  request: { query: LIST_TOP_REGIONS },
  result: { data: { region: mockRegions } },
};

function listMock(where: Record<string, unknown> = {}): MockedResponse {
  return {
    request: { query: ListProblemStatementsDocument, variables: { where } },
    result: { data: { problem_statement: [] } },
    maxUsageCount: Number.POSITIVE_INFINITY,
  };
}

describe('ProblemStatementsList region selection', () => {
  it('offers a region selector populated from the real top-level regions', async () => {
    renderWithProviders(<ProblemStatementsList />, {
      apolloMocks: [regionsMock, listMock()],
      initialEntries: ['/modeling/problem-statements'],
    });

    const addBtn = await screen.findByRole('button', { name: /add problem statement/i });
    await userEvent.click(addBtn);

    const regionSelect = await screen.findByRole('combobox', { name: /region/i });
    expect(regionSelect).toBeInTheDocument();
    await userEvent.click(regionSelect);
    // Real regions are present; the bogus 'DEFAULT' value is not offered.
    expect(await screen.findByRole('option', { name: 'South Sudan' })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Ethiopia' })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: /default/i })).not.toBeInTheDocument();
  });

  it('inserts the selected region id, never the bogus DEFAULT', async () => {
    const insertVars: Record<string, unknown>[] = [];
    const insertMock: MockedResponse = {
      request: { query: InsertProblemStatementDocument },
      variableMatcher: (vars) => {
        insertVars.push(vars);
        return true;
      },
      result: {
        data: { insert_problem_statement: { returning: [{ id: 'mint://problem_statement/new' }] } },
      },
    };
    const provenanceMock: MockedResponse = {
      request: { query: InsertProblemStatementProvenanceDocument },
      variableMatcher: () => true,
      result: { data: {} },
    };

    renderWithProviders(<ProblemStatementsList />, {
      apolloMocks: [
        regionsMock,
        listMock(),
        listMock({ region_id: { _eq: 'ethiopia' } }),
        insertMock,
        provenanceMock,
      ],
      initialEntries: ['/modeling/problem-statements'],
    });

    await userEvent.click(await screen.findByRole('button', { name: /add problem statement/i }));

    await screen.findByRole('combobox', { name: /region/i });
    await userEvent.click(screen.getByRole('combobox', { name: /region/i }));
    await userEvent.click(await screen.findByRole('option', { name: 'Ethiopia' }));

    await userEvent.type(screen.getByLabelText(/problem statement name/i), 'Test PS');
    await userEvent.click(screen.getByRole('button', { name: /submit/i }));

    await waitFor(() => expect(insertVars.length).toBeGreaterThan(0));
    expect(insertVars[0]?.regionId).toBe('ethiopia');
    expect(insertVars[0]?.regionId).not.toBe('DEFAULT');
  });

  it('auto-provisions a first task and default thread on create', async () => {
    const taskVars: Record<string, unknown>[] = [];
    const taskProvVars: Record<string, unknown>[] = [];
    const threadVars: Record<string, unknown>[] = [];
    const threadProvVars: Record<string, unknown>[] = [];

    const capture =
      (sink: Record<string, unknown>[]) =>
      (vars: Record<string, unknown>): boolean => {
        sink.push(vars);
        return true;
      };

    const mocks: MockedResponse[] = [
      regionsMock,
      listMock(),
      listMock({ region_id: { _eq: 'ethiopia' } }),
      {
        request: { query: InsertProblemStatementDocument },
        variableMatcher: () => true,
        result: { data: { insert_problem_statement: { returning: [{ id: 'ps-new' }] } } },
      },
      {
        request: { query: InsertProblemStatementProvenanceDocument },
        variableMatcher: () => true,
        result: { data: {} },
      },
      {
        request: { query: InsertTaskDocument },
        variableMatcher: capture(taskVars),
        result: { data: { insert_task: { returning: [{ id: 't-new', threads: [] }] } } },
      },
      {
        request: { query: InsertTaskProvenanceDocument },
        variableMatcher: capture(taskProvVars),
        result: { data: {} },
      },
      {
        request: { query: InsertThreadDocument },
        variableMatcher: capture(threadVars),
        result: { data: { insert_thread: { returning: [{ id: 'th-new' }] } } },
      },
      {
        request: { query: InsertThreadProvenanceDocument },
        variableMatcher: capture(threadProvVars),
        result: { data: { insert_thread_provenance_one: { thread_id: 'th-new' } } },
      },
    ];

    renderWithProviders(<ProblemStatementsList />, {
      apolloMocks: mocks,
      initialEntries: ['/modeling/problem-statements'],
    });

    await userEvent.click(await screen.findByRole('button', { name: /add problem statement/i }));
    await screen.findByRole('combobox', { name: /region/i });
    await userEvent.click(screen.getByRole('combobox', { name: /region/i }));
    await userEvent.click(await screen.findByRole('option', { name: 'Ethiopia' }));
    await userEvent.type(screen.getByLabelText(/problem statement name/i), 'Flood study');
    await userEvent.click(screen.getByRole('button', { name: /submit/i }));

    await waitFor(() => expect(taskVars.length).toBeGreaterThan(0));
    await waitFor(() => expect(threadVars.length).toBeGreaterThan(0));

    // Task seeded from the PS name + region, with both CREATE provenance rows.
    expect(taskVars[0]).toMatchObject({ name: 'Flood study', regionId: 'ethiopia' });
    expect(taskProvVars[0]).toMatchObject({ event: 'CREATE', userid: 'testuser' });
    // Default thread has a null name and a CREATE provenance.
    expect(threadVars[0]).toMatchObject({ name: null });
    expect(threadProvVars[0]).toMatchObject({ event: 'CREATE', userid: 'testuser' });
    // Task and thread are linked, and the thread's CREATE targets that thread.
    expect(threadVars[0]?.taskId).toBe(taskVars[0]?.id);
    expect(threadProvVars[0]?.threadId).toBe(threadVars[0]?.id);
  });

  it('shows all regions by default and counts on each card', async () => {
    const ev = {
      __typename: 'problem_statement_provenance',
      event: 'CREATE',
      timestamp: '2026-01-01T00:00:00+00:00',
      userid: 'testuser',
      notes: null,
    };
    const psWithCounts = {
      __typename: 'problem_statement',
      id: 'ps-counts',
      name: 'Counted study',
      owner_username: 'testuser',
      start_date: '2000-01-01',
      end_date: '2020-01-01',
      region_id: 'south_sudan',
      events: [ev],
      permissions: [],
      tasks: [
        {
          __typename: 'task',
          id: 't-1',
          threads: [
            {
              __typename: 'thread',
              id: 'th-1',
              thread_models: [{ __typename: 'thread_model', id: 'tm-1' }],
            },
            { __typename: 'thread', id: 'th-2', thread_models: [] },
          ],
        },
      ],
    };

    const listWithData: MockedResponse = {
      request: { query: ListProblemStatementsDocument, variables: { where: {} } },
      result: { data: { problem_statement: [psWithCounts] } },
      maxUsageCount: Number.POSITIVE_INFINITY,
    };

    renderWithProviders(<ProblemStatementsList />, {
      apolloMocks: [regionsMock, listWithData],
      initialEntries: ['/modeling/problem-statements'],
    });

    const card = await screen.findByRole('listitem', { name: 'Counted study' });
    expect(screen.getByText('all regions')).toBeInTheDocument();
    // 1 task · 2 sub-tasks · 1 with a model
    expect(within(card).getByText('2')).toBeInTheDocument(); // sub-task count
    expect(within(card).getAllByText('1')).toHaveLength(2); // task count + with-a-model
    expect(within(card).getByText('tasks', { exact: false })).toBeInTheDocument();
    expect(within(card).getByText('sub-tasks', { exact: false })).toBeInTheDocument();
    expect(within(card).getByText('with a model', { exact: false })).toBeInTheDocument();
  });
});

describe('ProblemStatementsList sharing', () => {
  const baseStatement = {
    __typename: 'problem_statement',
    start_date: '2000-01-01',
    end_date: '2020-01-01',
    region_id: 'south_sudan',
    events: [],
    tasks: [],
  };
  const statements = [
    {
      ...baseStatement,
      id: 'ps-mine',
      name: 'My study',
      owner_username: 'testuser',
      permissions: [],
    },
    {
      ...baseStatement,
      id: 'ps-theirs',
      name: 'Their study',
      owner_username: 'olive',
      permissions: [
        {
          __typename: 'problem_statement_permission',
          user_id: 'testuser',
          read: true,
          write: true,
        },
      ],
    },
    {
      ...baseStatement,
      id: 'ps-view',
      name: 'Viewed study',
      owner_username: 'olive',
      permissions: [
        { __typename: 'problem_statement_permission', user_id: '*', read: true, write: false },
      ],
    },
  ];
  const listMockWith: MockedResponse = {
    request: { query: ListProblemStatementsDocument, variables: { where: {} } },
    result: { data: { problem_statement: statements } },
    maxUsageCount: Number.POSITIVE_INFINITY,
  };

  function renderList() {
    return renderWithProviders(<ProblemStatementsList />, {
      apolloMocks: [regionsMock, listMockWith],
      initialEntries: ['/modeling/problem-statements'],
    });
  }

  it('offers Share only on statements the user owns', async () => {
    renderList();
    const mine = await screen.findByRole('listitem', { name: 'My study' });
    expect(within(mine).getByRole('button', { name: 'Share My study' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Share Their study' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Share Viewed study' })).not.toBeInTheDocument();
  });

  it('shows the owner, and Shared with you (Edit or View) on others', async () => {
    renderList();
    const mine = await screen.findByRole('listitem', { name: 'My study' });
    expect(within(mine).getByText(/testuser/)).toBeInTheDocument();
    expect(within(mine).queryByText(/shared with you/i)).not.toBeInTheDocument();

    const theirs = screen.getByRole('listitem', { name: 'Their study' });
    expect(within(theirs).getByText('Shared with you (Edit)')).toBeInTheDocument();
    expect(within(theirs).getByText(/olive/)).toBeInTheDocument();
    // An editor may edit but never delete or share.
    expect(within(theirs).getByRole('button', { name: 'Edit Their study' })).toBeInTheDocument();
    expect(
      within(theirs).queryByRole('button', { name: 'Delete Their study' }),
    ).not.toBeInTheDocument();

    const viewed = screen.getByRole('listitem', { name: 'Viewed study' });
    expect(within(viewed).getByText('Shared with you (View)')).toBeInTheDocument();
    expect(
      within(viewed).queryByRole('button', { name: 'Edit Viewed study' }),
    ).not.toBeInTheDocument();
  });

  it('opens the Share dialog from the row', async () => {
    renderList();
    await userEvent.click(await screen.findByRole('button', { name: 'Share My study' }));
    expect(
      await screen.findByRole('dialog', { name: /share problem statement/i }),
    ).toBeInTheDocument();
  });
});
