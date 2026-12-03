import { describe, expect, it } from 'vitest';
import { http, HttpResponse } from 'msw';

import { render, screen } from '@/test/utils/render';
import { server } from '@/test/msw/server';
import { GRAPH_RUN_KEY, findGraphRun, graphOutputText } from '@/lib/thread-graph';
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
