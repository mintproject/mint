import { describe, expect, it, vi } from 'vitest';
import { http, HttpResponse } from 'msw';

import { render, screen } from '@/test/utils/render';
import { server } from '@/test/msw/server';
import { GRAPH_RUN_KEY, ageText, findGraphRun, graphOutputText } from '@/lib/thread-graph';
import { ThreadGraphRunPanel } from '../ThreadGraphRunPanel';

const EM = 'http://em.test/v1';

describe('ThreadGraphRunPanel', () => {
  it('lists one row per node with status, steps done and outputs', async () => {
    server.use(
      http.get(`${EM}/threads/t1/graph/runs/ue_1`, () =>
        HttpResponse.json({
          run: { run_id: 'ue_1', status: 'completed' },
          nodes: [
            {
              key: '1',
              model_id: 'flowA',
              execution_id: 'e1',
              status: 'completed',
              steps: [
                { step: 1, name: 'a', status: 'completed', message: '' },
                { step: 2, name: 'b', status: 'completed', message: '' },
              ],
              outputs: [{ name: 'transcript', uri: 'tapis://sys/a.txt' }],
            },
            {
              key: '2',
              model_id: 'flowB',
              execution_id: null,
              status: 'running',
              steps: [
                { step: 1, name: 'a', status: 'completed', message: '' },
                { step: 2, name: 'b', status: 'running', message: '' },
                { step: 3, name: 'c', status: 'pending', message: '' },
              ],
              outputs: [],
            },
          ],
        }),
      ),
    );
    render(
      <ThreadGraphRunPanel
        ensembleManagerApi={EM}
        threadId="t1"
        runId="ue_1"
        names={{ flowA: 'Ingest flow', flowB: 'Summarise flow' }}
      />,
    );
    expect(await screen.findByTestId('graph-run-node-1')).toHaveTextContent('Ingest flow');
    expect(screen.getByTestId('graph-run-status-1')).toHaveTextContent('Completed');
    expect(screen.getByTestId('graph-run-steps-1')).toHaveTextContent('2/2 steps');
    expect(screen.getByTestId('graph-run-outputs-1')).toHaveTextContent(
      'transcript: tapis://sys/a.txt',
    );
    expect(screen.getByTestId('graph-run-node-2')).toHaveTextContent('Summarise flow');
    expect(screen.getByTestId('graph-run-status-2')).toHaveTextContent('Running');
    expect(screen.getByTestId('graph-run-steps-2')).toHaveTextContent('1/3 steps');
    expect(screen.queryByTestId('graph-run-outputs-2')).not.toBeInTheDocument();
  });

  function serveRun(status: string) {
    server.use(
      http.get(`${EM}/threads/t1/graph/runs/ue_1`, () =>
        HttpResponse.json({
          run: { run_id: 'ue_1', status },
          nodes: [
            { key: 't', model_id: 'flowA', status: 'completed', steps: [], outputs: [] },
            { key: 'd', model_id: 'flowB', status: 'completed', steps: [], outputs: [] },
          ],
        }),
      ),
    );
  }

  it('says how the run as a whole ended, or that it is still going', async () => {
    serveRun('completed');
    const first = render(
      <ThreadGraphRunPanel ensembleManagerApi={EM} threadId="t1" runId="ue_1" />,
    );
    expect(await screen.findByTestId('graph-run-overall-status')).toHaveTextContent('Completed');
    first.unmount();

    serveRun('adapter_running');
    render(<ThreadGraphRunPanel ensembleManagerApi={EM} threadId="t1" runId="ue_1" />);
    expect(await screen.findByTestId('graph-run-overall-status')).toHaveTextContent('In progress');
  });

  it('says when the run used an earlier Run map, and names the models it left out', async () => {
    serveRun('completed');
    const names = { flowA: 'Transcribe', flowB: 'Dictionary', flowC: 'Draft', flowD: 'Narrative' };
    const first = render(
      <ThreadGraphRunPanel
        ensembleManagerApi={EM}
        threadId="t1"
        runId="ue_1"
        names={names}
        currentModelIds={['flowA', 'flowB', 'flowC', 'flowD']}
      />,
    );
    expect(await screen.findByTestId('graph-run-earlier-map')).toHaveTextContent(
      'This run used an earlier Run map: 2 of the 4 models on it now. Not in this run: Draft, Narrative.',
    );
    first.unmount();

    render(
      <ThreadGraphRunPanel
        ensembleManagerApi={EM}
        threadId="t1"
        runId="ue_1"
        names={names}
        currentModelIds={['flowA', 'flowB']}
      />,
    );
    await screen.findByTestId('graph-run-overall-status');
    expect(screen.queryByTestId('graph-run-earlier-map')).not.toBeInTheDocument();
  });

  it('shows a reused node as Reused, with the run it came from and its age', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-03T13:00:00Z'));
    try {
      server.use(
        http.get(`${EM}/threads/t1/graph/runs/ue_3`, () =>
          HttpResponse.json({
            run: { run_id: 'ue_3', status: 'completed' },
            nodes: [
              {
                key: '1',
                model_id: 'flowA',
                status: 'reused',
                steps: [],
                outputs: [{ name: 'transcript', uri: 'tapis://sys/a.txt' }],
                reused_from: {
                  run_id: 'ue_old',
                  node_key: '1',
                  completed_at: '2026-12-03T10:00:00Z',
                },
              },
            ],
          }),
        ),
      );
      render(<ThreadGraphRunPanel ensembleManagerApi={EM} threadId="t1" runId="ue_3" />);
      expect(await screen.findByTestId('graph-run-status-1')).toHaveTextContent('Reused');
      expect(screen.getByTestId('graph-run-reused-1')).toHaveTextContent(
        'from run ue_old, 3 h ago',
      );
      expect(screen.getByTestId('graph-run-outputs-1')).toHaveTextContent('transcript');
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows a running model node with its job state and declared output labels', async () => {
    server.use(
      http.get(`${EM}/threads/t1/graph/runs/ue_4`, () =>
        HttpResponse.json({
          run: { run_id: 'ue_4', status: 'running' },
          nodes: [
            {
              key: 'm',
              model_id: 'mod1',
              kind: 'model',
              status: 'running',
              job: { uuid: 'abcdef12-3456', verified: true, health: 'stalled' },
              outputs: { head: 'tapis://sys/head.tif' },
            },
          ],
        }),
      ),
    );
    render(
      <ThreadGraphRunPanel
        ensembleManagerApi={EM}
        threadId="t1"
        runId="ue_4"
        names={{ mod1: 'Flow model' }}
        outputLabels={{ head: 'head raster' }}
      />,
    );
    expect(await screen.findByTestId('graph-run-model-m')).toHaveTextContent('Model');
    const job = screen.getByTestId('graph-run-job-m');
    expect(job).toHaveTextContent('abcdef12');
    expect(job).toHaveTextContent('verified');
    expect(screen.getByText('stalled')).toHaveClass('text-amber-800');
    expect(screen.getByTestId('graph-run-outputs-m')).toHaveTextContent(
      'head raster: tapis://sys/head.tif',
    );
  });

  it('shows a reused model node with the run it came from', async () => {
    server.use(
      http.get(`${EM}/threads/t1/graph/runs/ue_5`, () =>
        HttpResponse.json({
          run: { run_id: 'ue_5', status: 'completed' },
          nodes: [
            {
              key: 'm',
              model_id: 'mod1',
              kind: 'model',
              status: 'reused',
              outputs: { head: { location: 'tapis://sys/head.tif' } },
              reused_from: { run_id: 'ue_old' },
            },
          ],
        }),
      ),
    );
    render(<ThreadGraphRunPanel ensembleManagerApi={EM} threadId="t1" runId="ue_5" />);
    expect(await screen.findByTestId('graph-run-reused-m')).toHaveTextContent('from run ue_old');
    expect(screen.getByTestId('graph-run-status-m')).toHaveTextContent('Reused');
    expect(screen.getByTestId('graph-run-outputs-m')).toHaveTextContent(
      'head: tapis://sys/head.tif',
    );
  });

  it('says so when the run cannot be read', async () => {
    server.use(
      http.get(`${EM}/threads/t1/graph/runs/ue_2`, () =>
        HttpResponse.json({ message: 'nope' }, { status: 500 }),
      ),
    );
    render(<ThreadGraphRunPanel ensembleManagerApi={EM} threadId="t1" runId="ue_2" />);
    expect(await screen.findByText(/Could not read the graph run/)).toBeInTheDocument();
  });
});

describe('findGraphRun', () => {
  it('finds a run by its model_id or by the graph key', () => {
    expect(
      findGraphRun({ x: { run_id: 'a' }, y: { run_id: 'b', model_id: 'graph' } })?.run_id,
    ).toBe('b');
    expect(findGraphRun({ [GRAPH_RUN_KEY]: { run_id: 'c' } })?.run_id).toBe('c');
    expect(findGraphRun({ x: { run_id: 'a' } })).toBeUndefined();
    expect(findGraphRun(undefined)).toBeUndefined();
  });

  it('describes an output as a line', () => {
    expect(graphOutputText('tapis://x')).toBe('tapis://x');
    expect(graphOutputText({ label: 'L', url: 'u' })).toBe('L: u');
  });
});

describe('ageText', () => {
  const now = Date.parse('2026-12-03T12:00:00Z');
  it('words the age of a time', () => {
    expect(ageText('2026-12-03T11:59:40Z', now)).toBe('just now');
    expect(ageText('2026-12-03T11:15:00Z', now)).toBe('45 min ago');
    expect(ageText('2026-12-03T09:00:00Z', now)).toBe('3 h ago');
    expect(ageText('2026-12-01T12:00:00Z', now)).toBe('2 d ago');
    expect(ageText(undefined, now)).toBe('');
    expect(ageText('not a date', now)).toBe('');
  });
});
