import { describe, expect, it } from 'vitest';
import type { Thread } from '@/graphql/generated/modeling';
import { deriveStepStates } from '../deriveStepStates';

function makeThread(overrides: Partial<Thread> = {}): Thread {
  return {
    __typename: 'thread',
    id: 't1',
    name: '',
    task_id: 'task1',
    start_date: '2000-01-01',
    end_date: '2026-01-01',
    region_id: null,
    driving_variable_id: null,
    response_variable_id: null,
    events: [],
    permissions: [],
    thread_models: [],
    ...overrides,
  };
}

const oneModel = [
  {
    __typename: 'thread_model' as const,
    id: 'tm1',
    thread_id: 't1',
    modelcatalog_configuration_id: 'cfg1',
  },
];

describe('deriveStepStates', () => {
  it('locks every step after Framing when Goal is empty, and says why', () => {
    const s = deriveStepStates(makeThread({ name: '' }));
    expect(s.framing.locked).toBe(false);
    expect(s.models.locked).toBe(true);
    expect(s.models.summary).toBe('Set a goal in Framing first');
    expect(s.datasets.locked).toBe(true);
    expect(s.review.locked).toBe(true);
    expect(s.runs.locked).toBe(true);
  });

  it('unlocks Build the run as soon as a Goal exists', () => {
    const s = deriveStepStates(makeThread({ name: 'Flood extent' }));
    expect(s.framing.status).toBe('done');
    expect(s.models.locked).toBe(false);
    expect(s.datasets.locked).toBe(true);
    expect(s.datasets.summary).toBe('Add a model first');
  });

  it('summarises the models step as models and saved links', () => {
    const thread = makeThread({ name: 'X', thread_models: oneModel });
    expect(deriveStepStates(thread).models.summary).toBe('1 model');
    expect(deriveStepStates(thread, { graphLinks: 0 }).models.summary).toBe('1 model, 0 links');
    expect(deriveStepStates(thread, { graphLinks: 2 }).models.summary).toBe('1 model, 2 links');
  });

  it('unlocks Inputs and Review & run when >=1 model is selected, and keeps Settings locked', () => {
    const s = deriveStepStates(makeThread({ name: 'Flood extent', thread_models: oneModel }));
    expect(s.models.status).toBe('done');
    expect(s.datasets.locked).toBe(false);
    expect(s.datasets.status).toBe('upcoming');
    // Review & run lists what is missing itself, so it opens before the inputs are done.
    expect(s.review.locked).toBe(false);
    expect(s.parameters.locked).toBe(true);
    expect(s.parameters.summary).toBe('Give every input data first');
  });

  it('uses opts.datasetsComplete to mark Inputs done and unlock Settings', () => {
    const thread = makeThread({ name: 'Flood extent', thread_models: oneModel });
    const s = deriveStepStates(thread, { datasetsComplete: true });
    expect(s.datasets.status).toBe('done');
    expect(s.parameters.locked).toBe(false);
  });

  it('locks Monitor & results until a run starts, and marks Review & run done once one has', () => {
    const thread = makeThread({ name: 'X', thread_models: oneModel });
    const before = deriveStepStates(thread);
    expect(before.runs.locked).toBe(true);
    expect(before.runs.summary).toBe('Start a run in Review & run');
    const after = deriveStepStates(thread, { runStarted: true });
    expect(after.runs.locked).toBe(false);
    expect(after.review.status).toBe('done');
    expect(after.review.summary).toBe('Run started');
  });

  it('summarizes Framing as "<goal> · <region>" with "any region" when unset', () => {
    expect(deriveStepStates(makeThread({ name: 'Flood extent' })).framing.summary).toBe(
      'Flood extent · any region',
    );
    expect(
      deriveStepStates(makeThread({ name: 'Flood extent', region_id: 'Texas Gulf' })).framing
        .summary,
    ).toBe('Flood extent · Texas Gulf');
  });

  // #106: the stored id is a standard variable URI, which reads as noise in a
  // one-line step summary.
  it('adds the outcome to the Framing summary, by label when there is one', () => {
    expect(
      deriveStepStates(makeThread({ name: 'X', response_variable_id: 'sv-flood' })).framing.summary,
    ).toBe('X · any region · sv-flood');
    expect(
      deriveStepStates(
        makeThread({
          name: 'X',
          response_variable_id: 'https://w3id.org/okn/i/mint/DRAWDOWN',
          response_variable: {
            __typename: 'modelcatalog_standard_variable',
            id: 'https://w3id.org/okn/i/mint/DRAWDOWN',
            label: 'drawdown',
          },
        }),
      ).framing.summary,
    ).toBe('X · any region · drawdown');
  });

  describe('Monitor & results with partly finished runs', () => {
    const thread = makeThread({ name: 'X', thread_models: [{ id: 'tm' } as never] });
    const base = { datasetsComplete: true, parametersComplete: true };

    it('opens when one model has results, and says how far the runs are', () => {
      const s = deriveStepStates(thread, {
        ...base,
        runsComplete: false,
        resultsAvailable: true,
        finishedModels: { finished: 2, total: 3 },
      });
      expect(s.runs.locked).toBe(false);
      expect(s.runs.status).not.toBe('done');
      expect(s.runs.summary).toBe('Results ready · 2 of 3 complete');
    });

    it('stays locked while nothing has started or finished', () => {
      const s = deriveStepStates(thread, { ...base, finishedModels: { finished: 0, total: 3 } });
      expect(s.runs.locked).toBe(true);
    });
  });

  describe('Settings with required settings still empty', () => {
    const thread = makeThread({ name: 'X', thread_models: oneModel });
    const base = { datasetsComplete: true, parametersComplete: true };

    it('is done when nothing is missing', () => {
      const s = deriveStepStates(thread, { ...base, missingSettings: [] });
      expect(s.parameters.status).toBe('done');
      expect(s.parameters.summary).toBe('Configured');
    });

    it('is not done, and names the missing setting', () => {
      const s = deriveStepStates(thread, {
        ...base,
        missingSettings: ['Formulation draft: problem statement'],
      });
      expect(s.parameters.status).toBe('upcoming');
      expect(s.parameters.locked).toBe(false);
      expect(s.parameters.summary).toBe('Needs a value: Formulation draft: problem statement');
    });

    it('says how many more when several are missing', () => {
      const s = deriveStepStates(thread, {
        ...base,
        missingSettings: ['A: one', 'B: two', 'C: three'],
      });
      expect(s.parameters.summary).toBe('Needs a value: A: one +2 more');
    });

    it('stays locked, with the lock reason, when inputs are not done', () => {
      const s = deriveStepStates(thread, { missingSettings: ['A: one'] });
      expect(s.parameters.locked).toBe(true);
      expect(s.parameters.summary).toBe('Give every input data first');
    });
  });
});
