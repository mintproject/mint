import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  EnsembleManagerError,
  getThreadModelUpdate,
  postThreadModelUpdate,
  type ThreadModelUpdatePreview,
} from '@/lib/ensemble-manager';
import { UpdateModelDialog } from '../UpdateModelDialog';

vi.mock('@/lib/ensemble-manager', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ensemble-manager')>()),
  getThreadModelUpdate: vi.fn(),
  postThreadModelUpdate: vi.fn(),
}));

const get = vi.mocked(getThreadModelUpdate);
const post = vi.mocked(postThreadModelUpdate);

const preview = (over: Partial<ThreadModelUpdatePreview> = {}): ThreadModelUpdatePreview => ({
  from: { id: 'old', label: 'Flow v1' },
  to: {
    id: 'new',
    label: 'Flow v2',
    owner: 'alice',
    pieces: [
      { id: 'p1', label: 'Ingest' },
      { id: 'p2', label: 'Lexicon' },
    ],
  },
  kept: [{ kind: 'input', name: 'corpus' }],
  check: [],
  dropped: [],
  defaulted: [],
  needs: [],
  new_secrets: [],
  plan_hash: 'h1',
  ...over,
});

const onClose = vi.fn();
const onUpdated = vi.fn();

function renderDialog(over: Partial<React.ComponentProps<typeof UpdateModelDialog>> = {}) {
  return render(
    <UpdateModelDialog
      open
      api="/v1"
      threadId="t1"
      threadModelId="tm1"
      fromLabel="Flow v1"
      onClose={onClose}
      onUpdated={onUpdated}
      {...over}
    />,
  );
}

const updateButton = () => screen.getByRole('button', { name: 'Update' });
const done = {
  thread_model_id: 'tm1',
  from: { id: 'old', label: 'Flow v1' },
  to: { id: 'new', label: 'Flow v2' },
  graph: null,
  gaps: [],
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe('UpdateModelDialog', () => {
  it('names the models, the owner and the pieces, and hides empty sections', async () => {
    get.mockResolvedValue({ update: preview() });
    renderDialog();

    expect(await screen.findByText('Update Flow v1 to Flow v2')).toBeInTheDocument();
    expect(screen.getByText(/Owner alice/)).toHaveTextContent('Ingest, Lexicon');
    expect(screen.getByTestId('update-kept')).toHaveTextContent('Input corpus');
    for (const id of ['check', 'dropped', 'secrets', 'needs']) {
      expect(screen.queryByTestId(`update-${id}`)).not.toBeInTheDocument();
    }
  });

  it('shows the sections in order', async () => {
    get.mockResolvedValue({
      update: preview({
        check: [{ kind: 'input', name: 'a', reason: 'matched_by_variable' }],
        dropped: [{ kind: 'link', name: 'b', reason: 'no_match' }],
        defaulted: [{ kind: 'setting', name: 'c', reason: 'new_setting' }],
        new_secrets: [{ name: 'KEY', label: 'API key' }],
        needs: [{ kind: 'input', name: 'd', reason: 'required' }],
      }),
    });
    renderDialog();
    await screen.findByTestId('update-kept');
    const ids = ['kept', 'check', 'dropped', 'secrets', 'needs'].map((id) =>
      screen.getByTestId(`update-${id}`),
    );
    ids.slice(1).forEach((el, i) => {
      expect(ids[i]!.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });
    expect(screen.getByTestId('update-dropped')).toHaveTextContent('Setting c');
    expect(screen.getByTestId('update-secrets')).toHaveTextContent('API key');
    expect(screen.getByText('matched by variable, not by name')).toBeInTheDocument();
  });

  it('keeps Update off until every check item and the credentials are ticked, then confirms', async () => {
    get.mockResolvedValue({
      update: preview({
        check: [
          { kind: 'input', name: 'a', reason: 'matched_by_variable' },
          { kind: 'setting', name: 'b', reason: 'type_changed' },
        ],
        new_secrets: [{ name: 'KEY' }],
      }),
    });
    post.mockResolvedValue(done);
    renderDialog();
    await screen.findByTestId('update-check');
    expect(updateButton()).toBeDisabled();

    await userEvent.click(screen.getByLabelText('Input a'));
    await userEvent.click(screen.getByLabelText('Setting b'));
    expect(updateButton()).toBeDisabled();
    await userEvent.click(screen.getByLabelText('It may use these saved credentials'));
    expect(updateButton()).toBeEnabled();

    await userEvent.click(updateButton());
    await waitFor(() => expect(onUpdated).toHaveBeenCalled());
    expect(post).toHaveBeenCalledWith('/v1', 't1', 'tm1', {
      to: 'new',
      plan_hash: 'h1',
      confirmed: true,
    });
    expect(onUpdated).toHaveBeenCalledWith({ result: done, attention: 0 });
  });

  it('sends no confirmed flag when nothing needed a tick, and counts gaps and needs', async () => {
    get.mockResolvedValue({
      update: preview({ needs: [{ kind: 'input', name: 'd', reason: 'required' }] }),
    });
    post.mockResolvedValue({ ...done, gaps: [{ node: 'n1', input: 'x' }] });
    renderDialog();
    await screen.findByTestId('update-needs');
    await userEvent.click(updateButton());
    await waitFor(() => expect(onUpdated).toHaveBeenCalled());
    expect(post).toHaveBeenCalledWith('/v1', 't1', 'tm1', { to: 'new', plan_hash: 'h1' });
    expect(onUpdated.mock.calls[0]![0].attention).toBe(2);
  });

  it('moves to the version the server previewed', async () => {
    const base = preview();
    get.mockResolvedValue({
      update: preview({ to: { ...base.to, id: 'server-target' }, check: [], new_secrets: [] }),
    });
    post.mockResolvedValue(done);
    renderDialog();
    await waitFor(() => expect(updateButton()).toBeEnabled());
    await userEvent.click(updateButton());
    await waitFor(() => expect(post).toHaveBeenCalled());
    expect(post.mock.calls[0]![3]).toMatchObject({ to: 'server-target' });
  });

  it.each([
    ['PLAN_CHANGED', /thread changed/],
    ['UPDATE_TARGET_CHANGED', /newer version changed/],
  ])('reads the preview again on %s and says why', async (code, message) => {
    get
      .mockResolvedValueOnce({ update: preview() })
      .mockResolvedValueOnce({ update: preview({ plan_hash: 'h2' }) });
    post.mockRejectedValueOnce(new EnsembleManagerError(409, 'changed', code));
    renderDialog();
    await screen.findByTestId('update-kept');
    await userEvent.click(updateButton());

    expect(await screen.findByTestId('update-notice')).toHaveTextContent(message);
    await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
    expect(onUpdated).not.toHaveBeenCalled();

    post.mockResolvedValueOnce(done);
    await screen.findByTestId('update-kept');
    await userEvent.click(updateButton());
    await waitFor(() =>
      expect(post).toHaveBeenLastCalledWith('/v1', 't1', 'tm1', {
        to: 'new',
        plan_hash: 'h2',
      }),
    );
  });

  it('tells the user to wait for or cancel the run on THREAD_RUN_ACTIVE', async () => {
    get.mockResolvedValue({ update: preview() });
    post.mockRejectedValue(new EnsembleManagerError(409, 'busy', 'THREAD_RUN_ACTIVE'));
    renderDialog();
    await screen.findByTestId('update-kept');
    await userEvent.click(updateButton());

    expect(await screen.findByTestId('update-problem')).toHaveTextContent(
      /Wait for it to end or cancel it/,
    );
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('explains CONFIRMATION_REQUIRED without reading again', async () => {
    get.mockResolvedValue({ update: preview() });
    post.mockRejectedValue(new EnsembleManagerError(409, 'x', 'CONFIRMATION_REQUIRED'));
    renderDialog();
    await screen.findByTestId('update-kept');
    await userEvent.click(updateButton());
    expect(await screen.findByTestId('update-problem')).toHaveTextContent(/Tick every item/);
  });

  it('says there is no update when the preview is null', async () => {
    get.mockResolvedValue({ update: null });
    renderDialog();
    expect(await screen.findByTestId('update-none')).toHaveTextContent('No update available');
    expect(screen.queryByRole('button', { name: 'Update' })).not.toBeInTheDocument();
  });

  it('shows a load error', async () => {
    get.mockRejectedValue(new EnsembleManagerError(404, 'gone', 'THREAD_MODEL_NOT_FOUND'));
    renderDialog();
    expect(await screen.findByTestId('update-load-error')).toHaveTextContent(
      'no longer on the thread',
    );
  });

  it('offers Skip only when there is a next model', async () => {
    get.mockResolvedValue({ update: preview() });
    const onSkip = vi.fn();
    renderDialog({ onSkip });
    await userEvent.click(await screen.findByRole('button', { name: 'Skip' }));
    expect(onSkip).toHaveBeenCalled();
  });
});
