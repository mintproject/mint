/**
 * Phase 2b on the graph run panel: edit an output and continue, why a node was reused,
 * a refused edit, and an output that a run read as an edited copy.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { http, HttpResponse, type JsonBodyType } from 'msw';
import userEvent from '@testing-library/user-event';

import { renderWithProviders as render, screen, waitFor } from '@/test/utils/render';
import { server } from '@/test/msw/server';
import { setMintConfig } from '@/test/utils/mint-config';

const upload = vi.hoisted(() => ({
  uploadFilesToCatalog: vi.fn(),
  listUploadOrganizations: vi.fn(),
}));
vi.mock('@/lib/ckan-upload', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ckan-upload')>()),
  uploadFilesToCatalog: upload.uploadFilesToCatalog,
  listUploadOrganizations: upload.listUploadOrganizations,
}));

import { ThreadGraphRunPanel } from '../ThreadGraphRunPanel';
import { formatDateTime } from '@/lib/datetime';

const EM = 'http://em.test/v1';
const GRAPH_URL = `${EM}/threads/t1/graph`;
const EDIT_URL = 'https://ckan.example.org/dataset/ds-1/resource/res-9/download/lexicon.json';

const graph = {
  nodes: [
    { key: 'draft', model_id: 'flowA', reuse_policy: 'if_identical' },
    { key: 'finish', model_id: 'flowB' },
  ],
  links: [
    { from: { node: 'draft', output: 0 }, to: { node: 'finish', setting: 'lexicon_uri' } },
    { from: { node: 'draft', output: 1 }, to: { node: 'finish', input: 'in-1' } },
  ],
  edits: [
    {
      node: 'draft',
      output: 1,
      output_id: 'taxonomy',
      url: 'https://ckan.example.org/old',
      dataset_id: 'old',
      resource_id: 'r-old',
      recorded_by: 'alice',
      recorded_at: '2026-12-03T10:00:00Z',
    },
  ],
  updated_by: 'alice',
  updated_at: '2026-12-03T10:00:00Z',
};

const run = {
  run: { run_id: 'ue_1', status: 'completed', started_by: 'alice' },
  nodes: [
    {
      key: 'draft',
      model_id: 'flowA',
      status: 'completed',
      steps: [{ step: 1, name: 'a', status: 'completed' }],
      outputs: [
        { id: 'lexicon', label: 'draft lexicon', uri: 'tapis://sys/lexicon.json' },
        { id: 'taxonomy', label: 'taxonomy', uri: 'tapis://sys/taxonomy.json' },
        { id: 'log', label: 'log', uri: 'tapis://sys/log.txt' },
        { id: 'nowhere', label: 'pending output' },
      ],
    },
    { key: 'finish', model_id: 'flowB', status: 'running', steps: [], outputs: [] },
  ],
};

const UPLOADED = {
  notes: [],
  datasetId: 'ds-1',
  datasetName: 'Uploaded files',
  isPrivate: true,
  resources: [{ id: 'res-9', name: 'lexicon.json', url: EDIT_URL, selected: true }],
};

function serve(runBody: JsonBodyType = run) {
  server.use(
    http.get(GRAPH_URL, () => HttpResponse.json({ graph })),
    http.get(`${GRAPH_URL}/runs/ue_1`, () => HttpResponse.json(runBody)),
  );
}

function renderPanel(props: Record<string, unknown> = {}) {
  return render(
    <ThreadGraphRunPanel
      ensembleManagerApi={EM}
      threadId="t1"
      runId="ue_1"
      names={{ flowA: 'Draft', flowB: 'Finish' }}
      canEdit
      username="alice"
      {...props}
    />,
  );
}

describe('ThreadGraphRunPanel: edit this output and continue', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setMintConfig({ ENSEMBLE_MANAGER_API: EM });
    upload.listUploadOrganizations.mockResolvedValue([
      { id: 'org-1', name: 'o', title: 'Org One' },
    ]);
    upload.uploadFilesToCatalog.mockResolvedValue(UPLOADED);
  });
  afterEach(() => {
    delete (window as { __MINT_CONFIG__?: unknown }).__MINT_CONFIG__;
  });

  it('offers the button only on a located output that a link reads', async () => {
    serve();
    renderPanel();
    expect(await screen.findByTestId('graph-run-edit-draft-0')).toBeInTheDocument();
    expect(screen.getByTestId('graph-run-edit-draft-1')).toBeInTheDocument();
    // output 2 (a log) is read by no link; output 3 has no location.
    expect(screen.queryByTestId('graph-run-edit-draft-2')).not.toBeInTheDocument();
    expect(screen.queryByTestId('graph-run-edit-draft-3')).not.toBeInTheDocument();
    // the running node offers nothing
    expect(screen.queryByTestId('graph-run-edit-finish-0')).not.toBeInTheDocument();
  });

  it('offers nothing without canEdit or a signed-in user', async () => {
    serve();
    renderPanel({ canEdit: false });
    await screen.findByTestId('graph-run-node-draft');
    expect(screen.queryByTestId('graph-run-edit-draft-0')).not.toBeInTheDocument();
  });

  it('uploads privately, binds the edit into the graph, and does not submit', async () => {
    serve();
    const put = vi.fn();
    const submit = vi.fn();
    server.use(
      http.put(GRAPH_URL, async ({ request }) => {
        put(await request.json());
        return HttpResponse.json({ graph });
      }),
      http.post(`${GRAPH_URL}/submit`, () => {
        submit();
        return HttpResponse.json({});
      }),
    );
    const onGraphChanged = vi.fn();
    const onShowGraph = vi.fn();
    const user = userEvent.setup();
    renderPanel({ onGraphChanged, onShowGraph });
    await screen.findByTestId('graph-run-edit-draft-0');
    // two buttons (outputs 0 and 1): use the first.
    const first = screen.getAllByRole('button', { name: 'Edit this output and continue' })[0]!;
    await user.click(first);
    await waitFor(() => expect(screen.getByLabelText('Organisation')).toBeEnabled());
    await user.selectOptions(screen.getByLabelText('Organisation'), 'org-1');
    await user.upload(
      screen.getByTestId('upload-file-input'),
      new File(['{}'], 'lexicon.json', { type: 'application/json' }),
    );
    await user.click(screen.getByRole('button', { name: 'Upload 1 file' }));

    const bound = await screen.findByTestId('graph-run-bound');
    expect(bound).toHaveTextContent(
      'Bound: the next run of this graph reads your copy of draft lexicon. Run graph to continue.',
    );
    const params = upload.uploadFilesToCatalog.mock.calls[0]![0];
    expect(params).toMatchObject({ isPublic: false, multiple: false, variableOptional: true });
    expect(params.notes).toContain('ue_1');
    expect(params.notes).toContain('node draft');
    expect(params.notes).toContain('draft lexicon');

    const body = put.mock.calls[0]![0];
    expect(body.base_updated_at).toBe('2026-12-03T10:00:00Z');
    expect(body.nodes).toEqual(graph.nodes);
    expect(body.links).toEqual(graph.links);
    // the new edit is added beside the existing edit of another output
    expect(body.edits).toHaveLength(2);
    expect(body.edits[1]).toEqual({
      node: 'draft',
      output: 0,
      output_id: 'lexicon',
      url: EDIT_URL,
      dataset_id: 'ds-1',
      resource_id: 'res-9',
      from_run_id: 'ue_1',
    });
    expect(onGraphChanged).toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Go to the graph' }));
    expect(onShowGraph).toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
  });

  it('replaces an earlier edit of the same output', async () => {
    serve();
    const put = vi.fn();
    server.use(
      http.put(GRAPH_URL, async ({ request }) => {
        put(await request.json());
        return HttpResponse.json({ graph });
      }),
    );
    const user = userEvent.setup();
    renderPanel();
    await screen.findByTestId('graph-run-edit-draft-1');
    const buttons = screen.getAllByRole('button', { name: 'Edit this output and continue' });
    await user.click(buttons[1]!);
    await waitFor(() => expect(screen.getByLabelText('Organisation')).toBeEnabled());
    await user.selectOptions(screen.getByLabelText('Organisation'), 'org-1');
    await user.upload(
      screen.getByTestId('upload-file-input'),
      new File(['{}'], 'taxonomy.json', { type: 'application/json' }),
    );
    await user.click(screen.getByRole('button', { name: 'Upload 1 file' }));
    await screen.findByTestId('graph-run-bound');
    const edits = put.mock.calls[0]![0].edits;
    expect(edits).toHaveLength(1);
    expect(edits[0]).toMatchObject({ output: 1, output_id: 'taxonomy', dataset_id: 'ds-1' });
  });

  it('says the graph changed on 409 GRAPH_STALE and does not claim it is bound', async () => {
    serve();
    server.use(
      http.put(GRAPH_URL, () =>
        HttpResponse.json({ code: 'GRAPH_STALE', message: 'newer' }, { status: 409 }),
      ),
    );
    const user = userEvent.setup();
    renderPanel();
    await screen.findByTestId('graph-run-edit-draft-0');
    await user.click(screen.getAllByRole('button', { name: 'Edit this output and continue' })[0]!);
    await waitFor(() => expect(screen.getByLabelText('Organisation')).toBeEnabled());
    await user.selectOptions(screen.getByLabelText('Organisation'), 'org-1');
    await user.upload(
      screen.getByTestId('upload-file-input'),
      new File(['{}'], 'lexicon.json', { type: 'application/json' }),
    );
    await user.click(screen.getByRole('button', { name: 'Upload 1 file' }));
    expect(await screen.findByTestId('graph-run-problem')).toHaveTextContent(
      'The graph changed; reload',
    );
    expect(screen.queryByTestId('graph-run-bound')).not.toBeInTheDocument();
  });

  it('shows a 422 edit refusal with its message', async () => {
    serve();
    server.use(
      http.put(GRAPH_URL, () =>
        HttpResponse.json(
          { code: 'GRAPH_EDIT_REFUSED', message: 'that file is not in the catalog' },
          { status: 422 },
        ),
      ),
    );
    const user = userEvent.setup();
    renderPanel();
    await screen.findByTestId('graph-run-edit-draft-0');
    await user.click(screen.getAllByRole('button', { name: 'Edit this output and continue' })[0]!);
    await waitFor(() => expect(screen.getByLabelText('Organisation')).toBeEnabled());
    await user.selectOptions(screen.getByLabelText('Organisation'), 'org-1');
    await user.upload(
      screen.getByTestId('upload-file-input'),
      new File(['{}'], 'lexicon.json', { type: 'application/json' }),
    );
    await user.click(screen.getByRole('button', { name: 'Upload 1 file' }));
    const problem = await screen.findByTestId('graph-run-problem');
    expect(problem).toHaveTextContent('The edited copy was refused');
    expect(problem).toHaveTextContent('that file is not in the catalog');
  });
});

describe('ThreadGraphRunPanel: reuse, refused edit and edited outputs', () => {
  beforeEach(() => setMintConfig({ ENSEMBLE_MANAGER_API: EM }));
  afterEach(() => {
    delete (window as { __MINT_CONFIG__?: unknown }).__MINT_CONFIG__;
  });

  it('shows why a node was reused and how old the result is', async () => {
    server.use(
      http.get(`${GRAPH_URL}/runs/ue_2`, () =>
        HttpResponse.json({
          run: { run_id: 'ue_2', status: 'completed' },
          nodes: [
            {
              key: 'a',
              model_id: 'flowA',
              status: 'reused',
              steps: [],
              outputs: [],
              reused_from: { run_id: 'ue_old', reason: 'identical', age_seconds: 7200 },
            },
            {
              key: 'b',
              model_id: 'flowB',
              status: 'reused',
              steps: [],
              outputs: [],
              reused_from: { run_id: 'ue_old', reason: 'policy', age_seconds: 90000 },
            },
          ],
        }),
      ),
    );
    render(<ThreadGraphRunPanel ensembleManagerApi={EM} threadId="t1" runId="ue_2" />);
    const a = await screen.findByTestId('graph-run-reused-a');
    expect(a).toHaveTextContent('from run ue_old, 2 h ago');
    expect(screen.getByTestId('graph-run-reused-reason-a')).toHaveTextContent(
      'Same inputs, settings and code.',
    );
    expect(screen.getByTestId('graph-run-reused-b')).toHaveTextContent('1 d ago');
    expect(screen.getByTestId('graph-run-reused-reason-b')).toHaveTextContent(
      'Reused by your policy: this node calls an external service with your secret',
    );
  });

  it('shows a refused edit step under its node and keeps it out of the step count', async () => {
    serve({
      run: { run_id: 'ue_1', status: 'failed' },
      nodes: [
        {
          key: 'draft',
          model_id: 'flowA',
          status: 'completed',
          steps: [
            { step: 1, name: 'a', status: 'completed' },
            {
              step: 'edit:taxonomy',
              task_id: 'n1__edit-taxonomy',
              status: 'failed',
              message: 'the edited copy was refused: the file changed since it was planned',
            },
          ],
          outputs: [],
        },
      ],
    });
    render(<ThreadGraphRunPanel ensembleManagerApi={EM} threadId="t1" runId="ue_1" />);
    expect(await screen.findByTestId('graph-run-edit-step-draft-taxonomy')).toHaveTextContent(
      'the edited copy was refused: the file changed since it was planned',
    );
    expect(screen.getByTestId('graph-run-steps-draft')).toHaveTextContent('1/1 steps');
  });

  it('notes an edited output with its recorder, and the runner when different', async () => {
    serve({
      run: { run_id: 'ue_1', status: 'completed', started_by: 'bob' },
      nodes: [
        {
          key: 'draft',
          model_id: 'flowA',
          status: 'completed',
          steps: [],
          outputs: [
            {
              id: 'lexicon',
              label: 'draft lexicon',
              uri: 'tapis://sys/lexicon.json',
              edited: {
                recorded_by: 'alice',
                recorded_at: '2026-12-03T10:00:00Z',
                dataset_id: 'ds-1',
                resource_id: 'res-9',
                url: EDIT_URL,
                sha256: 'abcdef0123456789',
              },
            },
            {
              id: 'taxonomy',
              label: 'taxonomy',
              uri: 'tapis://sys/taxonomy.json',
              edited: { recorded_by: 'bob', recorded_at: '2026-12-03T10:00:00Z' },
            },
          ],
        },
      ],
    });
    render(<ThreadGraphRunPanel ensembleManagerApi={EM} threadId="t1" runId="ue_1" />);
    const note = await screen.findByTestId('graph-run-edited-draft-0');
    // Shown in the user's own time zone.
    expect(note).toHaveTextContent(
      `recorded by alice on ${formatDateTime('2026-12-03T10:00Z')}; run by bob`,
    );
    expect(note).toHaveTextContent('ds-1');
    expect(note).toHaveTextContent('abcdef012345');
    const same = screen.getByTestId('graph-run-edited-draft-1');
    expect(same).toHaveTextContent('recorded by bob');
    expect(same).not.toHaveTextContent('run by');
  });
});
