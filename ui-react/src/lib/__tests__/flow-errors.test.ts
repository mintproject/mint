import { describe, expect, it } from 'vitest';
import { EnsembleManagerError } from '@/lib/ensemble-manager';
import {
  credentialsLink,
  flowErrorMessage,
  FLOW_ERROR_CODES,
  FlowSettingsMissingError,
  missingFlowSettings,
  missingGraphSettings,
  nodeSettingLabel,
  runGroupRefusal,
  splitNodeArgument,
  stepErrorText,
} from '@/lib/flow-errors';
import type { ThreadGraphLink } from '@/lib/ensemble-manager';

const refuse = (code: string, details?: unknown) =>
  flowErrorMessage(new EnsembleManagerError(422, 'refused', code, details));

describe('credential refusals', () => {
  it('lists the credentials not saved', () => {
    const m = refuse('FLOW_SECRET_MISSING', {
      secrets: [{ name: 'model_server', fields: ['api_key', 'chat_base_url'] }],
    });
    expect(m?.lines.join('\n')).toContain('model_server (api_key, chat_base_url)');
  });
  it('names the credential that changed', () => {
    expect(refuse('FLOW_SECRET_CHANGED', { name: 'model_server' })?.lines.join(' ')).toContain(
      '"model_server"',
    );
  });
  it('names the step for the piece refusals', () => {
    expect(refuse('SECRET_PIECE_UNSUPPORTED', { step: 's2' })?.lines.join(' ')).toContain('s2');
    expect(refuse('SECRET_PIECE_NOT_TRUSTED', { step: 's3' })?.lines.join(' ')).toContain('s3');
  });
  it('words a failed credential fetch in a step', () => {
    expect(stepErrorText('STEP_SECRET_FETCH_FAILED: 404')).toBe(
      'A step could not fetch your saved credential. Check it still exists, then run again.',
    );
  });
  it("words the library loader's refusal of the piece owner's token in a step", () => {
    const text = stepErrorText('SSM_LIBRARY_AUTH_REJECTED: GitHub answered 401');
    expect(text).toContain('owner must replace the token');
    expect(text).not.toContain('SSM_');
    expect(stepErrorText('boom SSM_GITHUB_TOKEN_MISSING')).toContain('Ask the owner');
    for (const code of [
      'SSM_LIBRARY_DOWNLOAD_REFUSED',
      'SSM_LIBRARY_DOWNLOAD_FAILED',
      'SSM_LIBRARY_HASH_MISMATCH',
      'SSM_LIBRARY_ARCHIVE_LAYOUT',
    ]) {
      expect(stepErrorText(`${code}: x`), code).toContain("could not load its piece's code");
    }
  });
});

describe('flowErrorMessage', () => {
  it('is null for an error that is not a flow refusal', () => {
    expect(flowErrorMessage(new Error('boom'))).toBeNull();
    expect(flowErrorMessage(new EnsembleManagerError(500, 'x', 'SOMETHING_ELSE'))).toBeNull();
    expect(flowErrorMessage(new EnsembleManagerError(500, 'x'))).toBeNull();
  });

  it('has a message for every flow code', () => {
    for (const code of FLOW_ERROR_CODES) {
      const message = refuse(code);
      expect(message?.title, code).toBeTruthy();
      expect(message?.lines.length, code).toBeGreaterThan(0);
    }
  });

  it('names the unbound input', () => {
    const m = refuse('FLOW_INPUT_UNBOUND', { input: 'dem' });
    expect(m?.lines.join(' ')).toContain('"dem"');
  });

  it('names the input that takes one dataset and the datasets chosen', () => {
    // The Ensemble Manager sends how many files were chosen, as a number.
    const m = refuse('FLOW_FANOUT_UNSUPPORTED', { input: 'dem', datasets: 2 });
    expect(m?.title).toMatch(/one file/i);
    expect(m?.lines.join('\n')).toContain('"dem"');
    expect(m?.lines.join('\n')).toContain('2 files chosen');
  });

  it("lists the author's settings", () => {
    const m = refuse('FLOW_SETTINGS_NOT_ACCEPTED', {
      defaults: { title: 'Dictionary', n: 3 },
      links: [{ step: 3, setting: 'lexicon_uri', from: { step: 2, output: 0 } }],
    });
    expect(m?.lines.join('\n')).toContain("chosen by the flow's author");
    expect(m?.lines).toEqual(
      expect.arrayContaining([
        'title: Dictionary',
        'n: 3',
        "Step 3 - lexicon uri: taken from step 2's output 1",
      ]),
    );
  });

  it('reads details nested under a second details key', () => {
    const m = refuse('FLOW_INPUT_UNBOUND', { details: { input: 'dem' } });
    expect(m?.lines.join(' ')).toContain('"dem"');
  });

  it('carries the run already in progress', () => {
    const m = refuse('FLOW_ALREADY_RUNNING', { run_id: 'ue_7' });
    expect(m?.runId).toBe('ue_7');
    expect(m?.lines.join(' ')).toContain('ue_7');
    expect(refuse('FLOW_ALREADY_RUNNING')?.runId).toBeUndefined();
  });

  it("asks to plan again when the plan is not the caller's or an argument is fixed", () => {
    expect(refuse('FLOW_PLAN_NOT_YOURS')?.lines.join(' ')).toMatch(/run again/i);
    const fixed = refuse('FLOW_ARGUMENT_FIXED', { arguments: ['title'] });
    expect(fixed?.lines).toContain('title');
  });

  it('names the settings the author fixed or hid, and which', () => {
    const refused = refuse('FLOW_SETTING_REFUSED', { fixed: ['match_mode'], hidden: ['internal'] });
    expect(refused?.title).toBe('A setting is fixed or hidden by the flow');
    expect(refused?.lines).toEqual(
      expect.arrayContaining(['match_mode (fixed)', 'internal (hidden)']),
    );
  });

  it('lists the pieces that are not approved and the problems with their steps', () => {
    const stored = refuse('STORED_SOURCE_REFUSED', {
      problems: [{ code: 'NOT_APPROVED', message: 'piece p1 is not approved', step: 'clean' }],
    });
    expect(stored?.lines.join('\n')).toContain('Step clean: piece p1 is not approved');
    const checks = refuse('FLOW_DOES_NOT_CHECK_OUT', {
      problems: [{ code: 'TYPE_MISMATCH', message: 'csv into raster', step: 'join' }, 'loose text'],
    });
    expect(checks?.lines).toEqual(
      expect.arrayContaining(['Step join: csv into raster (TYPE_MISMATCH)', 'loose text']),
    );
  });

  it('shows the server message for a failed flow', () => {
    const m = flowErrorMessage(new EnsembleManagerError(500, 'step two died', 'FLOW_FAILED'));
    expect(m?.lines).toEqual(['step two died']);
  });
});

describe('settings a flow run must supply', () => {
  const plan = {
    parameters: [
      { name: 'output_uri', required: true },
      { name: 'top_n', required: false },
      { name: 'title', required: true, default: 'Dictionary' },
      { name: 'source_uri', required: true, managed: true },
    ],
  };

  it('names a required setting with no default and no value from the thread', () => {
    expect(missingFlowSettings(plan)).toEqual(['output_uri']);
    expect(missingFlowSettings({ ...plan, parameter_values: { output_uri: '' } })).toEqual([
      'output_uri',
    ]);
  });

  it('is satisfied by a value the thread holds', () => {
    expect(
      missingFlowSettings({ ...plan, parameter_values: { output_uri: 'tapis://sys/out' } }),
    ).toEqual([]);
  });

  it('reads as an instruction, with the settings named', () => {
    const m = flowErrorMessage(new FlowSettingsMissingError(['output_uri']));
    expect(m?.title).toMatch(/needs a setting/i);
    expect(m?.lines).toContain('output uri');
  });

  it('says Settings step, never Parameters step, in the missing-setting message', () => {
    const m = flowErrorMessage(new FlowSettingsMissingError(['output_uri']));
    expect(m?.lines[0]).toContain('Settings step');
    expect(m?.lines.join(' ')).not.toContain('Parameters step');
  });

  it('names the flow for a setting of a graph node when the flow is known', () => {
    const m = flowErrorMessage(new FlowSettingsMissingError(['nn1__problem_statement']), {
      n1: 'Formulation draft',
    });
    expect(m?.lines).toContain('Formulation draft: problem statement');
  });

  it("explains the adapter's refusal of a missing or malformed setting", () => {
    const m = flowErrorMessage(
      new EnsembleManagerError(422, 'x', 'INVALID_PARAMETERS', {
        parameters: { output_uri: 'required' },
      }),
    );
    expect(m?.lines).toContain('output uri: required');
  });

  it('says Settings step, never Parameters step, for an unusable setting', () => {
    const m = flowErrorMessage(
      new EnsembleManagerError(422, 'x', 'INVALID_PARAMETERS', {
        parameters: { output_uri: 'required' },
      }),
    );
    expect(m?.lines[0]).toContain('Settings step');
    expect(m?.lines.join(' ')).not.toContain('Parameters step');
  });

  it('names the flow, the setting and the reason for a graph node', () => {
    const m = flowErrorMessage(
      new EnsembleManagerError(422, 'x', 'INVALID_PARAMETERS', {
        parameters: { nn1__problem_statement: 'is required', nzz__top_n: 'must be a number' },
      }),
      { n1: 'Formulation draft' },
    );
    expect(m?.lines).toContain('Formulation draft: problem statement: is required');
    // A key the thread's graph does not know keeps the bare setting title.
    expect(m?.lines).toContain('top n: must be a number');
  });

  it('shows a setting with no reason as its label alone', () => {
    const m = flowErrorMessage(
      new EnsembleManagerError(422, 'x', 'INVALID_PARAMETERS', {
        parameters: { nn1__problem_statement: '' },
      }),
      { n1: 'Formulation draft' },
    );
    expect(m?.lines).toContain('Formulation draft: problem statement');
  });
});

describe('splitNodeArgument', () => {
  it('splits the node key from the setting name', () => {
    expect(splitNodeArgument('nn1__problem_statement')).toEqual({
      key: 'n1',
      setting: 'problem_statement',
    });
    expect(splitNodeArgument('n2__max_minutes')).toEqual({ key: '2', setting: 'max_minutes' });
  });

  it('is null for a name that is not node-prefixed', () => {
    expect(splitNodeArgument('problem_statement')).toBeNull();
    expect(splitNodeArgument('n1_problem')).toBeNull();
    expect(splitNodeArgument('n__x')).toBeNull();
  });

  it('labels with the flow name when known, else the bare title', () => {
    expect(nodeSettingLabel('nn1__problem_statement', { n1: 'Formulation draft' })).toBe(
      'Formulation draft: problem statement',
    );
    expect(nodeSettingLabel('nn1__problem_statement')).toBe('problem statement');
    expect(nodeSettingLabel('output_uri')).toBe('output uri');
  });
});

describe('the computing service and credential refusals', () => {
  it('words a refused submission without upstream text', () => {
    const m = flowErrorMessage(
      new EnsembleManagerError(
        502,
        'upstream said: secret detail',
        'TAPIS_WORKFLOW_SUBMISSION_FAILED',
      ),
    );
    expect(m?.title).toBe('The computing service did not accept the run');
    expect(m?.lines).toEqual([
      'Try again. If it fails again, pass the code TAPIS_WORKFLOW_SUBMISSION_FAILED to your project contact.',
    ]);
    expect(JSON.stringify(m)).not.toContain('secret detail');
  });

  it('links one missing credential to the add form, prefilled with its name and fields', () => {
    const m = refuse('FLOW_SECRET_MISSING', {
      secrets: [{ name: 'model_server', fields: ['api_key', 'chat_base_url'] }],
    });
    expect(m?.action).toEqual({
      label: 'Add this credential',
      to: '/account/credentials?add=model_server&fields=api_key%2Cchat_base_url',
    });
  });
  it('keeps the plain Saved credentials link when two are missing', () => {
    const m = refuse('FLOW_SECRET_MISSING', {
      secrets: [
        { name: 'model_server', fields: ['api_key'] },
        { name: 'other', fields: ['token'] },
      ],
    });
    expect(m?.action).toEqual({ label: 'Open Saved credentials', to: '/account/credentials' });
  });
  it('encodes a credential link and carries only names', () => {
    expect(credentialsLink('a b&c', ['x', 'y'])).toBe(
      '/account/credentials?add=a+b%26c&fields=x%2Cy',
    );
    expect(credentialsLink('model_server')).toBe('/account/credentials?add=model_server');
  });
});

describe('missingGraphSettings', () => {
  const graph = (links: ThreadGraphLink[] = []) => ({
    nodes: [
      { key: 'n1', kind: 'flow' },
      { key: 'n2', kind: 'flow' },
      { key: 'm1', kind: 'model' },
    ],
    links,
  });
  const names = { n1: 'Formulation draft', n2: 'Summary' };
  const plan = {
    parameters: [
      { name: 'nn1__problem_statement', required: true },
      { name: 'nn2__lexicon', required: true },
      { name: 'nn2__tone', required: true, default: 'plain' },
      { name: 'nn1__source', required: true, managed: true },
      { name: 'nn1__max_minutes', required: false },
      { name: 'nm1__max_minutes', required: true },
      { name: 'nm1__queue', required: true },
    ],
    parameter_values: {},
  };

  it('names the flow and setting of each required setting with no value', () => {
    expect(missingGraphSettings(plan, graph(), names)).toEqual([
      {
        nodeKey: 'n1',
        flowName: 'Formulation draft',
        setting: 'problem_statement',
        title: 'problem statement',
        label: 'Formulation draft: problem statement',
      },
      {
        nodeKey: 'n2',
        flowName: 'Summary',
        setting: 'lexicon',
        title: 'lexicon',
        label: 'Summary: lexicon',
      },
    ]);
  });

  it('linked setting counts as filled', () => {
    const link: ThreadGraphLink = {
      from: { node: 'n1', output: 0 },
      to: { node: 'n2', setting: 'lexicon' },
    };
    expect(missingGraphSettings(plan, graph([link]), names).map((m) => m.label)).toEqual([
      'Formulation draft: problem statement',
    ]);
  });

  it('counts a link into an input as nothing for a setting', () => {
    const link: ThreadGraphLink = {
      from: { node: 'n1', output: 0 },
      to: { node: 'n2', input: 'lexicon' },
    };
    expect(missingGraphSettings(plan, graph([link]), names)).toHaveLength(2);
  });

  it('leaves out managed settings and the run options of a model node', () => {
    const labels = missingGraphSettings(plan, graph(), names).map((m) => m.setting);
    expect(labels).not.toContain('source');
    expect(labels).not.toContain('max_minutes');
    expect(labels).not.toContain('queue');
  });

  it('is satisfied by a value the thread holds', () => {
    const held = { ...plan, parameter_values: { nn1__problem_statement: 'How much?' } };
    expect(missingGraphSettings(held, graph(), names).map((m) => m.setting)).toEqual(['lexicon']);
  });

  it('gives none when an older server sends no parameters', () => {
    expect(missingGraphSettings({}, graph(), names)).toEqual([]);
  });

  it('uses the bare title when the flow name is not known', () => {
    expect(missingGraphSettings(plan, graph(), {})[0]?.label).toBe('problem statement');
  });
});

describe('collection and gather refusals', () => {
  it('names the input and reason a collection was refused, nested once or twice', () => {
    const m = refuse('FLOW_COLLECTION_REFUSED', { details: { input: 'dem', reason: 'too many' } });
    expect(m?.lines.join(' ')).toContain('"dem"');
    expect(m?.lines.join(' ')).toContain('too many');
  });

  it('says which file was refused, counting from one', () => {
    const m = refuse('FLOW_COLLECTION_RESOURCE_REFUSED', { index: 2, reason: 'http is refused' });
    expect(m?.lines.join(' ')).toContain('File 3');
    expect(m?.lines.join(' ')).toContain('http is refused');
  });

  it('names the system for a scratch folder it cannot find, and folds the server words away', () => {
    const m = refuse('FLOW_STAGING_UNRESOLVED', {
      reason: 'no_job_history',
      system: 'ls6',
      system_label: 'Lonestar6',
    });
    expect(m?.title).toBe('We cannot find your Lonestar6 scratch folder yet');
    expect(m?.lines.join(' ')).toContain('Use “Set up my Lonestar6 workspace” in the run checks');
    expect(m?.lines.join(' ')).toContain('run any job on Lonestar6 once');
    expect(m?.lines.join(' ')).not.toContain('Ensemble manager returned');
    expect(m?.detail).toBeTruthy();
  });

  it('offers a dataset instead when an input cannot be staged', () => {
    const m = refuse('INPUT_STAGING_UNRESOLVED', {
      reason: 'no_job_history',
      system_label: 'Lonestar6',
    });
    expect(m?.lines.join(' ')).toContain('choose a dataset for that input');
  });

  it('asks to sign in again when the token was not accepted', () => {
    const m = refuse('FLOW_STAGING_UNRESOLVED', { reason: 'not_signed_in' });
    expect(m?.title).toBe('Your sign-in was not accepted');
  });

  it('keeps the server message out of the lines when the reason is unknown', () => {
    const m = flowErrorMessage(
      new EnsembleManagerError(409, 'no scratch for alice', 'FLOW_STAGING_UNRESOLVED'),
    );
    expect(m?.lines.join(' ')).not.toContain('no scratch for alice');
    expect(m?.detail).toBe('no scratch for alice');
  });

  it('names the file and host for a login failure', () => {
    const m = refuse('GATHER_RESOURCE_NEEDS_LOGIN', { index: 4, host: 'data.example.org' });
    expect(m?.lines[0]).toBe(
      'One of the files needs a login this flow does not have: file 4 on data.example.org',
    );
  });

  it('has a title for every other gather code', () => {
    for (const code of [
      'GATHER_ADDRESS_REFUSED',
      'GATHER_TOO_LARGE',
      'GATHER_RESOURCE_FAILED',
      'GATHER_STAGING_FAILED',
    ]) {
      expect(refuse(code)?.title, code).toBeTruthy();
    }
  });

  it('rewrites a step error that carries a gather code and leaves others alone', () => {
    expect(stepErrorText('GATHER_TOO_LARGE: 2 GB')).toContain('too large');
    expect(stepErrorText('plain failure')).toBe('plain failure');
  });
});

describe('runGroupRefusal', () => {
  const refused = (code: string, details?: unknown) =>
    new EnsembleManagerError(403, 'server text', code, details);

  it('names the group and the contact for a user who is not in the run group', () => {
    const m = runGroupRefusal(
      refused('RUN_GROUP_NOT_MEMBER', { group: 'adapter-ops', contact: 'help@example.org' }),
    );
    expect(m?.title).toBe('You cannot run workflows yet');
    expect(m?.lines).toEqual([
      'You are not in the run group adapter-ops. Ask a DYNAMO admin to add you.',
      'Or write to help@example.org.',
    ]);
  });

  it('covers both causes when Tapis refused the group read for another reason', () => {
    const m = runGroupRefusal(
      refused('RUN_GROUP_NO_ACCESS', { group: 'adapter-ops', contact: 'help@example.org' }),
    );
    expect(m?.lines.join(' ')).toContain(
      'You are not in the run group adapter-ops, or your account cannot use Tapis Workflows.',
    );
    expect(m?.lines.join(' ')).toContain('write to help@example.org');
  });

  it('still reads without details, as a stored run failure has none', () => {
    const m = runGroupRefusal(new EnsembleManagerError(0, '', 'RUN_GROUP_NOT_MEMBER'));
    expect(m?.lines).toEqual(['You are not in the run group. Ask a DYNAMO admin to add you.']);
  });

  it('never shows the server text, and ignores other errors', () => {
    const m = runGroupRefusal(refused('RUN_GROUP_NOT_MEMBER'));
    expect(JSON.stringify(m)).not.toContain('server text');
    expect(runGroupRefusal(refused('FLOW_FAILED'))).toBeNull();
    expect(runGroupRefusal(new Error('boom'))).toBeNull();
  });

  it('is what flowErrorMessage answers for a flow run refused the same way', () => {
    const error = refused('RUN_GROUP_NOT_MEMBER', { group: 'g' });
    expect(flowErrorMessage(error)).toEqual(runGroupRefusal(error));
  });
});
