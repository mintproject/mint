import { describe, expect, it } from 'vitest';
import { http, HttpResponse } from 'msw';
import userEvent from '@testing-library/user-event';

import { render, screen, within } from '@/test/utils/render';
import { server } from '@/test/msw/server';
import type { RunMapModel } from '@/lib/run-map';
import { ThreadGraphRunPanel } from '../ThreadGraphRunPanel';

const EM = 'http://em.test/v1';

const models: RunMapModel[] = [
  {
    id: 'trans',
    name: 'Transcribe only',
    isFlow: true,
    outputLabels: ['Transcripts'],
    needs: [{ id: 'rec', name: 'recordings', varIds: [], varLabels: [], optional: false }],
  },
  {
    id: 'dict',
    name: 'Dictionary',
    isFlow: true,
    outputLabels: ['Lexicon'],
    needs: [{ id: 'docs', name: 'documents', varIds: [], varLabels: [], optional: false }],
  },
];

function serve() {
  server.use(
    http.get(`${EM}/threads/t1/graph`, () =>
      HttpResponse.json({
        graph: {
          nodes: [
            { key: 't', model_id: 'trans' },
            { key: 'd', model_id: 'dict' },
          ],
          links: [{ from: { node: 't', output: 0 }, to: { node: 'd', input: 'docs' } }],
        },
      }),
    ),
    http.get(`${EM}/threads/t1/graph/runs/ue_9`, () =>
      HttpResponse.json({
        run: { run_id: 'ue_9', status: 'failed' },
        nodes: [
          {
            key: 't',
            model_id: 'trans',
            status: 'failed',
            error_message: 'the job ended with status FAILED: Error: filesystem /work is over 95%',
            steps: [
              { step: 'nt__gather-1', name: 'Gather Recordings', status: 'completed' },
              {
                step: 1,
                name: 'transcribe-recordings',
                status: 'failed',
                message: 'the job ended with status FAILED',
              },
            ],
            outputs: [{ node: 't', step: 1, output: 0, location: null, value: null }],
          },
          {
            key: 'd',
            model_id: 'dict',
            status: 'failed',
            error_message: 'upstream node failed',
            steps: [{ step: 2, name: 'Sensemaking: ingest corpus', status: 'pending' }],
          },
        ],
      }),
    ),
  );
}

describe('ThreadGraphRunPanel drawn as the Run map', () => {
  it('draws one box per model of the run, each with its state, and no editing controls', async () => {
    serve();
    render(
      <ThreadGraphRunPanel
        ensembleManagerApi={EM}
        threadId="t1"
        runId="ue_9"
        names={{ trans: 'Transcribe only', dict: 'Dictionary' }}
        models={models}
      />,
    );
    expect(await screen.findByTestId('run-map-run-t')).toHaveTextContent('Failed');
    expect(screen.getByTestId('run-map-node-t')).toHaveTextContent('Transcribe only');
    expect(screen.getByTestId('run-map-node-t')).toHaveTextContent('1 of 2 steps');
    expect(screen.getByTestId('run-map-run-d')).toHaveTextContent('Failed');
    // The steps are the model's own, under its box, never the whole run's under one name.
    expect(screen.queryByTestId('run-map-node-nt__gather-1')).not.toBeInTheDocument();
    expect(screen.queryByTestId('run-map-add-t')).not.toBeInTheDocument();
    expect(screen.queryByTestId('run-map-remove-node-t')).not.toBeInTheDocument();
    expect(screen.queryByText('[object Object]')).not.toBeInTheDocument();
  });

  it('shows the failed model first, with its reason and its steps, and another on a click', async () => {
    serve();
    render(
      <ThreadGraphRunPanel
        ensembleManagerApi={EM}
        threadId="t1"
        runId="ue_9"
        names={{ trans: 'Transcribe only', dict: 'Dictionary' }}
        models={models}
      />,
    );
    expect(await screen.findByTestId('graph-run-error-t')).toHaveTextContent(
      'filesystem /work is over 95%',
    );
    const steps = screen.getByTestId('graph-run-step-list-t');
    expect(steps).toHaveTextContent('Gather Recordings');
    expect(steps).toHaveTextContent('transcribe-recordings');
    expect(screen.queryByTestId('graph-run-node-d')).not.toBeInTheDocument();

    await userEvent.click(screen.getByTestId('run-map-select-d'));
    expect(screen.getByTestId('graph-run-error-d')).toHaveTextContent('upstream node failed');
    expect(screen.getByTestId('graph-run-step-list-d')).toHaveTextContent(
      'Sensemaking: ingest corpus',
    );
    expect(screen.queryByTestId('graph-run-node-t')).not.toBeInTheDocument();
  });

  it('puts the selected node in a side panel, and moves it with the selection', async () => {
    serve();
    render(
      <ThreadGraphRunPanel
        ensembleManagerApi={EM}
        threadId="t1"
        runId="ue_9"
        names={{ trans: 'Transcribe only', dict: 'Dictionary' }}
        models={models}
      />,
    );
    const panel = await screen.findByTestId('graph-run-side-panel');
    expect(within(panel).getByTestId('graph-run-node-t')).toBeInTheDocument();
    expect(screen.getByTestId('run-map-select-t')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText(/listed under Results below/)).toBeInTheDocument();
    await userEvent.click(screen.getByTestId('run-map-select-d'));
    expect(
      within(screen.getByTestId('graph-run-side-panel')).getByTestId('graph-run-node-d'),
    ).toBeInTheDocument();
  });

  it('opens on the running node when none failed, and on the first when all wait', async () => {
    const respond = (statuses: [string, string]) =>
      server.use(
        http.get(`${EM}/threads/t1/graph`, () => HttpResponse.json({ graph: null })),
        http.get(`${EM}/threads/t1/graph/runs/ue_9`, () =>
          HttpResponse.json({
            run: { run_id: 'ue_9', status: 'running' },
            nodes: [
              { key: 't', model_id: 'trans', status: statuses[0], steps: [] },
              { key: 'd', model_id: 'dict', status: statuses[1], steps: [] },
            ],
          }),
        ),
      );
    const panel = (
      <ThreadGraphRunPanel
        ensembleManagerApi={EM}
        threadId="t1"
        runId="ue_9"
        names={{ trans: 'Transcribe only', dict: 'Dictionary' }}
        models={models}
      />
    );
    respond(['completed', 'running']);
    const first = render(panel);
    expect(await screen.findByTestId('graph-run-node-d')).toBeInTheDocument();
    first.unmount();
    respond(['waiting', 'waiting']);
    render(panel);
    expect(await screen.findByTestId('graph-run-node-t')).toBeInTheDocument();
    expect(screen.getByTestId('run-map-run-t')).toHaveTextContent('Waiting');
    // The side panel uses the same word as the map.
    expect(screen.getByTestId('graph-run-status-t')).toHaveTextContent('Waiting');
  });
});
