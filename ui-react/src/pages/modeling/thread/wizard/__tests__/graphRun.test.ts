import { describe, expect, it } from 'vitest';

import { EnsembleManagerError } from '@/lib/ensemble-manager';
import { FlowSettingsMissingError } from '@/lib/flow-errors';
import { problemFor } from '../graphRun';

const refuse = (code: string | undefined, details?: unknown, message = 'refused by the server') =>
  new EnsembleManagerError(422, message, code, details);

describe('problemFor: flow refusals first', () => {
  it('words a flow refusal with flowErrorMessage', () => {
    const problem = problemFor(refuse('FLOW_INPUT_UNBOUND', { input: 'dem' }));
    expect(problem.title).toBe('This flow has an input with no data');
    expect(problem.lines.join(' ')).toContain('"dem"');
  });

  it('names the flow and the setting for an unusable setting of a node', () => {
    const problem = problemFor(
      refuse('INVALID_PARAMETERS', { parameters: { nn1__problem_statement: 'is required' } }),
      { n1: 'Formulation draft' },
    );
    expect(problem.lines).toContain('Formulation draft: problem statement: is required');
    expect(problem.lines[0]).toContain('Settings step');
  });

  it('keeps the bare setting title for a node the graph does not name', () => {
    const problem = problemFor(
      refuse('INVALID_PARAMETERS', { parameters: { nzz__top_n: 'must be a number' } }),
      { n1: 'Formulation draft' },
    );
    expect(problem.lines).toContain('top n: must be a number');
  });

  it('names the flow for a setting the run is missing', () => {
    const problem = problemFor(new FlowSettingsMissingError(['nn1__problem_statement']), {
      n1: 'Formulation draft',
    });
    expect(problem.lines).toContain('Formulation draft: problem statement');
  });

  it('still works with no names passed (the single-flow path)', () => {
    const problem = problemFor(new FlowSettingsMissingError(['output_uri']));
    expect(problem.lines).toContain('output uri');
  });

  it('words a refused submission plainly, with the code and no upstream text', () => {
    const problem = problemFor(
      refuse('TAPIS_WORKFLOW_SUBMISSION_FAILED', undefined, 'tapis said: 500 internal detail'),
    );
    expect(problem.title).toBe('The computing service did not accept the run');
    expect(problem.lines).toEqual([
      'Try again. If it fails again, pass the code TAPIS_WORKFLOW_SUBMISSION_FAILED to your project contact.',
    ]);
    expect(JSON.stringify(problem)).not.toContain('internal detail');
  });

  it('links a missing credential to Saved credentials and names it', () => {
    const problem = problemFor(
      refuse('FLOW_SECRET_MISSING', { secrets: [{ name: 'model_server', fields: ['api_key'] }] }),
    );
    expect(problem.lines.join('\n')).toContain('model_server (api_key)');
    expect(problem.action).toEqual({
      label: 'Add this credential',
      to: '/account/credentials?add=model_server&fields=api_key',
    });
  });

  it('carries the run in progress for a flow that is already running', () => {
    const problem = problemFor(refuse('FLOW_ALREADY_RUNNING', { run_id: 'ue_1' }));
    expect(problem.runId).toBe('ue_1');
  });
});

describe('problemFor: graph refusals', () => {
  it('still words a graph code', () => {
    expect(problemFor(refuse('GRAPH_ALREADY_RUNNING', { run_id: 'ue_9' })).runId).toBe('ue_9');
    expect(problemFor(refuse('GRAPH_TOO_MANY_MODELS')).title).toBe('Too many models');
    expect(
      problemFor(refuse('GRAPH_NOTHING_TO_RUN', { reused_from: { n1: 'ue_5' } })).lines[0],
    ).toContain('Run ue_5 already has');
  });

  it('words a graph code from the shared table', () => {
    expect(problemFor(refuse('GRAPH_NODE_PAUSES')).title).toBe('This flow pauses');
  });
});

describe('problemFor: anything else is a generic line', () => {
  it('gives the code for an unknown code and never the raw text', () => {
    const problem = problemFor(
      refuse('SOMETHING_NEW', undefined, 'Ensemble manager returned 422: /srv/x token=abc'),
    );
    expect(problem.title).toBe('The graph could not be run');
    expect(problem.lines).toEqual([
      'Try again. If it fails again, pass the code SOMETHING_NEW to your project contact.',
    ]);
    expect(JSON.stringify(problem)).not.toContain('/srv/x');
  });

  it('omits the code clause when there is no code', () => {
    const problem = problemFor(refuse(undefined, undefined, 'The request could not be completed.'));
    expect(problem.lines).toEqual(['Try again. If it fails again, tell your project contact.']);
  });

  it('does not show a code that is not shaped like one', () => {
    const problem = problemFor(refuse('some free text from a server'));
    expect(problem.lines.join(' ')).not.toContain('some free text');
  });

  it('gives the generic line for an error that is not from the server', () => {
    const problem = problemFor(new Error('TypeError: cannot read properties of undefined'));
    expect(problem.title).toBe('The graph could not be run');
    expect(problem.lines.join(' ')).not.toContain('TypeError');
    expect(problemFor('plain string failure').lines.join(' ')).not.toContain('plain string');
  });
});
