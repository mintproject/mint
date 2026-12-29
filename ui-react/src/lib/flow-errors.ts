/**
 * Plain-language refusals for a flow run.
 *
 * The Ensemble Manager refuses a flow plan or submit with a machine code and
 * structured details. A person needs the sentence and the specifics (which
 * input, which step, which settings), so this maps one to the other. Pure: no
 * React, no fetch.
 */
import { EnsembleManagerError, type ThreadGraphLink } from './ensemble-manager';
import { settingTitle } from './flow-settings';

/** Where a refusal can send the person to put things right. */
export interface FlowErrorAction {
  label: string;
  /** An in-app route. */
  to: string;
}

/** Flow names by graph node key, for naming the flow a refusal is about. */
export type NodeNames = Record<string, string>;

/** The saved credentials page, where a missing credential is added. */
export const SAVED_CREDENTIALS_ROUTE = '/account/credentials';

/**
 * The Saved credentials page with the add form prefilled: the credential's name and the names of
 * its fields. Only names travel in the address, never a value.
 */
export function credentialsLink(name: string, fields: readonly string[] = []): string {
  const names = fields.filter(Boolean);
  const query = new URLSearchParams({ add: name });
  if (names.length > 0) query.set('fields', names.join(','));
  return `${SAVED_CREDENTIALS_ROUTE}?${query.toString()}`;
}

export interface FlowErrorMessage {
  title: string;
  lines: string[];
  /** The run already in progress, for `FLOW_ALREADY_RUNNING`. */
  runId?: string;
  /** The server's own words, for someone helping the user; shown folded away. */
  detail?: string;
  /** Somewhere to go to fix it, for a place that can show a link. */
  action?: FlowErrorAction;
}

export const FLOW_ERROR_CODES = [
  'FLOW_INPUT_UNBOUND',
  'FLOW_FANOUT_UNSUPPORTED',
  'FLOW_SETTINGS_NOT_ACCEPTED',
  'FLOW_ALREADY_RUNNING',
  'FLOW_PLAN_NOT_YOURS',
  'FLOW_ARGUMENT_FIXED',
  'FLOW_SETTING_REFUSED',
  'STORED_SOURCE_REFUSED',
  'FLOW_DOES_NOT_CHECK_OUT',
  'FLOW_REGION_INVALID',
  'FLOW_OUTPUTS_UNREPORTED',
  'FLOW_FAILED',
  'FLOW_COLLECTION_REFUSED',
  'FLOW_COLLECTION_RESOURCE_REFUSED',
  'FLOW_STAGING_UNRESOLVED',
  'INPUT_STAGING_UNRESOLVED',
  'FLOW_SECRET_MISSING',
  'FLOW_SECRET_CHANGED',
  'PIECE_OWNER_CREDENTIAL_MISSING',
  'PIECE_OWNER_CREDENTIAL_EXPIRED',
  'PIECE_OWNER_CREDENTIAL_CHANGED',
  'PIECE_OWNER_PIECE_NOT_APPROVED',
  'PIECE_OWNER_APPROVAL_CHANGED',
  'PIECE_OWNER_REPOSITORY_MISMATCH',
  'SECRET_NAME_BOTH_SOURCES',
  'TAPIS_WORKFLOW_SUBMISSION_FAILED',
  'SECRET_PIECE_UNSUPPORTED',
  'SECRET_PIECE_NOT_TRUSTED',
  'GATHER_RESOURCE_NEEDS_LOGIN',
  'GATHER_ADDRESS_REFUSED',
  'GATHER_TOO_LARGE',
  'GATHER_RESOURCE_FAILED',
  'GATHER_STAGING_FAILED',
  'GATHER_FILE_INVALID',
  'FLOW_NOT_AWAITING_EDIT',
  'FLOW_RESUME_NOT_YOURS',
  'RUN_RESUME_FORBIDDEN',
  'FLOW_REPLACEMENT_INVALID',
  'FLOW_REPLACEMENT_NOT_EDITABLE',
  'FLOW_REPLACEMENT_REFUSED',
  'FLOW_RESUME_VALUE_MISSING',
  'FLOW_RESUME_VALUE_REFUSED',
  'FLOW_RESUME_ARGUMENT_CLASH',
] as const;

type Details = Record<string, unknown>;

function asDetails(details: unknown): Details {
  return details && typeof details === 'object' && !Array.isArray(details)
    ? (details as Details)
    : {};
}

/** A detail field, whether the server nests it under `details` once or twice. */
function field(details: unknown, key: string): unknown {
  const d = asDetails(details);
  return d[key] ?? asDetails(d.details)[key];
}

function text(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value == null) return '';
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/** `lexicon_uri` as `lexicon uri`. */
function settingLabel(name: string): string {
  return name.replace(/[_-]+/g, ' ').trim() || name;
}

/** A setting's value in words; never raw JSON. */
function valueWords(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value == null) return 'not set';
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return value.map(valueWords).join(', ');
  if (typeof value === 'object') {
    return Object.entries(value as Details)
      .map(([key, item]) => `${settingLabel(key)} ${valueWords(item)}`)
      .join(', ');
  }
  return String(value);
}

/** The steps of a flow as the plan lists them, for naming a step in a line. */
type StepNames = ReadonlyArray<{ step: string | number; name?: string }>;

function stepLabel(step: unknown, steps: StepNames): string {
  const found = steps.find((s) => String(s.step) === String(step));
  return `Step ${text(step)}${found?.name ? `, ${found.name}` : ''}`;
}

function wholeNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;
}

/**
 * One readable line for a setting a flow fills from an earlier step's output:
 * "Step 3, Score lexicon - lexicon uri: taken from step 2's output 1". An
 * unknown shape shows the setting's name, or just that the flow sets it.
 */
export function describeFlowLink(link: unknown, steps: StepNames = []): string {
  const l = link && typeof link === 'object' ? (link as Details) : {};
  const setting = typeof l.setting === 'string' && l.setting ? settingLabel(l.setting) : '';
  const from = l.from && typeof l.from === 'object' ? (l.from as Details) : null;
  const fromStep = from?.step;
  const output = wholeNumber(from?.output);
  if (!setting || fromStep == null || output == null) {
    return `${setting || 'A setting'}: set by the flow`;
  }
  const label = typeof from?.label === 'string' && from.label ? from.label : `output ${output + 1}`;
  const owner = l.step != null ? `${stepLabel(l.step, steps)} - ` : '';
  return `${owner}${setting}: taken from step ${text(fromStep)}'s ${label}`;
}

/** One readable line for a value the flow's author fixed. */
export function describeFlowDefault(name: string, value: unknown): string {
  return `${settingLabel(name)}: ${valueWords(value)}`;
}

/** The author's settings as one line per fixed value then one line per link. */
export function flowSettingsLines(
  settings: { defaults?: Record<string, unknown>; links?: unknown[] },
  steps: StepNames = [],
): string[] {
  const defaults = Object.entries(settings.defaults ?? {}).map(([name, value]) =>
    describeFlowDefault(name, value),
  );
  const links = (settings.links ?? []).map((link) => describeFlowLink(link, steps));
  return [...defaults, ...links];
}

function problemLines(problems: unknown[]): string[] {
  return problems.map((p) => {
    if (p && typeof p === 'object') {
      const { code, message, step } = p as Details;
      const prefix = step ? `Step ${text(step)}: ` : '';
      const body = text(message) || text(code);
      return `${prefix}${body}${message && code ? ` (${text(code)})` : ''}`;
    }
    return text(p);
  });
}

/** A flow's plan asks for settings the thread has no value for. */
export class FlowSettingsMissingError extends Error {
  constructor(readonly settings: string[]) {
    super(`This flow needs a value for: ${settings.join(', ')}`);
    this.name = 'FlowSettingsMissingError';
  }
}

/**
 * The settings a flow's plan requires that have neither a default nor a value
 * from the thread. Settings the service fills in itself are left out.
 */
export function missingFlowSettings(plan: {
  parameters?: Array<{ name?: string; required?: boolean; default?: unknown; managed?: boolean }>;
  parameter_values?: Record<string, unknown>;
}): string[] {
  const given = plan.parameter_values ?? {};
  return (plan.parameters ?? []).flatMap((p) => {
    const name = p.name;
    if (!name || !p.required || p.managed) return [];
    if (p.default !== undefined && p.default !== null) return [];
    const value = given[name];
    return value === undefined || value === null || value === '' ? [name] : [];
  });
}

/**
 * A graph setting's name is `n<key>__<setting>`, where `<key>` names the node that holds it.
 * Null for a name that is not written that way.
 */
export function splitNodeArgument(name: string): { key: string; setting: string } | null {
  const found = /^n([a-z0-9]{1,16})__(.+)$/.exec(name);
  return found ? { key: found[1]!, setting: found[2]! } : null;
}

/**
 * A setting as a person reads it: "Formulation draft: problem statement" for a node's
 * setting whose flow is known, otherwise the bare title ("problem statement").
 */
export function nodeSettingLabel(name: string, nodeNames: NodeNames = {}): string {
  const split = splitNodeArgument(name);
  if (!split) return settingTitle(name);
  const flow = nodeNames[split.key];
  const title = settingTitle(split.setting);
  return flow ? `${flow}: ${title}` : title;
}

/** A required setting of a graph's flow that has no value to run with. */
export interface MissingGraphSetting {
  nodeKey: string;
  flowName: string;
  /** The setting's name within its flow. */
  setting: string;
  title: string;
  /** "<Flow name>: <title>", or the title when the flow's name is not known. */
  label: string;
}

/** A required setting a prepared run found empty, by the thread model that holds it. */
export interface MissingRunSetting {
  /** "<Flow name>: <title>", as the run controls list it. */
  label: string;
  /** The thread's model (the flow) the setting belongs to. */
  modelId: string;
  /** The setting's name within its flow: the flow parameter's name. */
  setting: string;
}

/**
 * The required settings of a planned graph's flows that nothing fills: no default, no
 * value on the thread, and no link from another node. A model node holds only run
 * options, never a required setting. A plan from an older server without
 * `parameters` gives none.
 */
export function missingGraphSettings(
  plan: Parameters<typeof missingFlowSettings>[0],
  graph: { nodes: Array<{ key: string; kind?: string }>; links: ThreadGraphLink[] },
  nodeNames: NodeNames = {},
): MissingGraphSetting[] {
  const linked = new Set(
    graph.links.flatMap((link) =>
      'setting' in link.to ? [`${link.to.node}\u0000${link.to.setting}`] : [],
    ),
  );
  return missingFlowSettings(plan).flatMap((name) => {
    const split = splitNodeArgument(name);
    if (!split) return [];
    const node = graph.nodes.find((candidate) => candidate.key === split.key);
    if (node?.kind === 'model') return [];
    if (linked.has(`${split.key}\u0000${split.setting}`)) return [];
    const flowName = nodeNames[split.key] ?? '';
    const title = settingTitle(split.setting);
    return [
      {
        nodeKey: split.key,
        flowName,
        setting: split.setting,
        title,
        label: flowName ? `${flowName}: ${title}` : title,
      },
    ];
  });
}

const GATHER_TITLES: Record<string, string> = {
  GATHER_RESOURCE_NEEDS_LOGIN: 'A file needs a login this flow does not have',
  GATHER_ADDRESS_REFUSED: 'A file location was refused',
  GATHER_TOO_LARGE: 'The files are too large to gather',
  GATHER_RESOURCE_FAILED: 'A file could not be fetched',
  GATHER_STAGING_FAILED: 'The files could not be placed on the computing system',
  GATHER_FILE_INVALID: 'The edited file cannot be used',
};

/** A failed gather step: the title for its code, with the file and host when known. */
function gatherMessage(code: string, serverMessage: string, details: unknown): FlowErrorMessage {
  const lines: string[] = [];
  if (code === 'GATHER_RESOURCE_NEEDS_LOGIN') {
    const file = text(field(details, 'index') ?? field(details, 'file'));
    const host = text(field(details, 'host'));
    const found = /file\s+(\d+)\s+on\s+(\S+)/i.exec(serverMessage);
    const n = file || found?.[1];
    const on = host || found?.[2];
    lines.push(
      n && on
        ? `One of the files needs a login this flow does not have: file ${n} on ${on}`
        : 'One of the files needs a login this flow does not have.',
    );
  } else if (serverMessage) {
    lines.push(serverMessage);
  }
  if (lines.length === 0) lines.push('Open the run to see which file.');
  return { title: GATHER_TITLES[code] ?? code, lines };
}

const GATHER_CODE = /\bGATHER_[A-Z_]+\b/;

const SECRET_FETCH_FAILED = 'STEP_SECRET_FETCH_FAILED';

/**
 * What the pieces' library loader writes in a step's error text when GitHub refuses the
 * piece owner's token, or the step was given none. The loader runs inside the step, so
 * these codes reach the user only as step error text, never as a response code.
 */
const LIBRARY_AUTH_REJECTED = 'SSM_LIBRARY_AUTH_REJECTED';
const LIBRARY_TOKEN_MISSING = 'SSM_GITHUB_TOKEN_MISSING';
const LIBRARY_LOAD_FAILED =
  /\bSSM_LIBRARY_(?:DOWNLOAD_REFUSED|DOWNLOAD_FAILED|HASH_MISMATCH|ARCHIVE_LAYOUT)\b/;

/**
 * A failed step's error text in plain words when it carries a gather code,
 * otherwise the text unchanged.
 */
export function stepErrorText(raw: string): string {
  if (raw.includes(SECRET_FETCH_FAILED)) {
    return 'A step could not fetch your saved credential. Check it still exists, then run again.';
  }
  if (raw.includes(LIBRARY_AUTH_REJECTED)) {
    return "A step could not load its piece's code: GitHub did not accept the token the piece owner provided. The owner must replace the token. You do not need to save anything.";
  }
  if (raw.includes(LIBRARY_TOKEN_MISSING)) {
    return "A step was not given the piece owner's token. Ask the owner of the piece to provide it, then run again.";
  }
  if (LIBRARY_LOAD_FAILED.test(raw)) {
    return "A step could not load its piece's code from the repository. Run again; if it fails again, ask the owner of the piece.";
  }
  const code = GATHER_CODE.exec(raw)?.[0];
  if (!code || !(code in GATHER_TITLES)) return raw;
  return flowErrorText(gatherMessage(code, raw, undefined));
}

/**
 * A run whose working folder on the computing system cannot be named. The adapter
 * says why (`reason`) and on which system (`system_label`); its own words go in
 * `detail`, not in the lines the user reads.
 */
function stagingMessage(code: string, serverMessage: string, details: unknown): FlowErrorMessage {
  const label = text(field(details, 'system_label')) || 'the computing system';
  const reason = text(field(details, 'reason'));
  const detail = serverMessage || undefined;
  if (reason === 'not_signed_in') {
    return {
      title: 'Your sign-in was not accepted',
      lines: ['Sign out and sign in again, then send the run again.'],
      detail,
    };
  }
  if (reason === 'no_job_history') {
    return {
      title: `We cannot find your ${label} scratch folder yet`,
      lines: [
        `The run keeps its files in your ${label} scratch folder, and we learn where it is from a job you have run there.`,
        `Use “Set up my ${label} workspace” in the run checks (or run any job on ${label} once), then send the run again.`,
        ...(code === 'INPUT_STAGING_UNRESOLVED'
          ? ['Or choose a dataset for that input in the data step.']
          : []),
      ],
      detail,
    };
  }
  return {
    title: "The run's working folder could not be set up",
    lines: [
      'Send the run again. If it fails again, pass the details below to your project contact.',
    ],
    detail,
  };
}

/**
 * The message for a run the adapter refused because the user is not in its Tapis
 * Workflows run group (`RUN_GROUP_NOT_MEMBER`), or because Tapis refused the group
 * read for another reason (`RUN_GROUP_NO_ACCESS`). Any model can be refused this
 * way, not only flows. Null for any other error.
 */
export function runGroupRefusal(error: unknown): FlowErrorMessage | null {
  if (!(error instanceof EnsembleManagerError)) return null;
  const { code, details } = error;
  if (code !== 'RUN_GROUP_NOT_MEMBER' && code !== 'RUN_GROUP_NO_ACCESS') return null;
  const groupName = text(field(details, 'group'));
  const group = groupName ? `the run group ${groupName}` : 'the run group';
  const contact = text(field(details, 'contact'));
  const title = 'You cannot run workflows yet';
  if (code === 'RUN_GROUP_NOT_MEMBER') {
    return {
      title,
      lines: [
        `You are not in ${group}. Ask a DYNAMO admin to add you.`,
        ...(contact ? [`Or write to ${contact}.`] : []),
      ],
    };
  }
  return {
    title,
    lines: [
      `You are not in ${group}, or your account cannot use Tapis Workflows.`,
      contact ? `Ask a DYNAMO admin, or write to ${contact}.` : 'Ask a DYNAMO admin.',
    ],
  };
}

/** The message for a flow refusal, or null for an error that is not one. */
export function flowErrorMessage(
  error: unknown,
  nodeNames: NodeNames = {},
): FlowErrorMessage | null {
  if (error instanceof FlowSettingsMissingError) {
    return {
      title: 'This flow needs a setting filled in',
      lines: [
        'Give these a value in the Settings step, save, then run again.',
        ...error.settings.map((name) => nodeSettingLabel(name, nodeNames)),
      ],
    };
  }
  if (!(error instanceof EnsembleManagerError)) return null;
  const { code, details } = error;
  const serverMessage = error.message;
  switch (code) {
    case 'FLOW_INPUT_UNBOUND': {
      const input = text(field(details, 'input'));
      return {
        title: 'This flow has an input with no data',
        lines: [
          input
            ? `Choose a dataset for the input "${input}" in the data step, then run again.`
            : 'Choose a dataset for every input of the flow in the data step, then run again.',
        ],
      };
    }
    case 'FLOW_FANOUT_UNSUPPORTED': {
      const input = text(field(details, 'input'));
      const chosen = field(details, 'datasets');
      const count = typeof chosen === 'number' ? chosen : list(chosen).length;
      return {
        title: 'This input takes one file',
        lines: [
          `${input ? `The input "${input}"` : 'An input'} has ${count || 'more than one'} files chosen, and the flow takes one. Keep one in the data step, then run again.`,
        ],
      };
    }
    case 'FLOW_SETTINGS_NOT_ACCEPTED': {
      const settings = flowSettingsLines({
        defaults: asDetails(field(details, 'defaults')),
        links: list(field(details, 'links')),
      });
      return {
        title: "The flow's own settings were not accepted",
        lines: [
          "These were chosen by the flow's author and will be used with your account. Accept them to run.",
          ...settings,
        ],
      };
    }
    case 'FLOW_ALREADY_RUNNING': {
      const runId = text(field(details, 'run_id'));
      return {
        title: 'This flow is already running',
        lines: [
          runId
            ? `Run ${runId} is still in progress. Wait for it to finish, or cancel it, before running again.`
            : 'A run is still in progress. Wait for it to finish, or cancel it, before running again.',
        ],
        ...(runId ? { runId } : {}),
      };
    }
    case 'FLOW_PLAN_NOT_YOURS':
      return {
        title: 'That plan belongs to someone else',
        lines: ['Press Run again to make a new plan with your own account.'],
      };
    case 'FLOW_ARGUMENT_FIXED': {
      const args = list(field(details, 'arguments')).map(text);
      return {
        title: 'A setting is fixed by the flow',
        lines: [
          'The flow does not let a run change these settings. Plan again without them.',
          ...args,
        ],
      };
    }
    case 'FLOW_SETTING_REFUSED': {
      const fixed = list(field(details, 'fixed')).map(text);
      const hidden = list(field(details, 'hidden')).map(text);
      return {
        title: 'A setting is fixed or hidden by the flow',
        lines: [
          "The flow's author fixed or hid these settings, so a run cannot change them. Remove your value and run again.",
          ...fixed.map((name) => `${name} (fixed)`),
          ...hidden.map((name) => `${name} (hidden)`),
        ],
      };
    }
    case 'STORED_SOURCE_REFUSED': {
      const problems = problemLines(list(field(details, 'problems')));
      return {
        title: 'A piece of this flow is not approved for you',
        lines: [
          "One or more of its pieces is someone else's code that an administrator has not approved, so it will not run with your account.",
          ...problems,
        ],
      };
    }
    case 'FLOW_DOES_NOT_CHECK_OUT': {
      const problems = problemLines(list(field(details, 'problems')));
      return {
        title: 'This flow does not fit its pieces or its data',
        lines: [
          'The steps and the chosen data do not agree, so the run was not started.',
          ...problems,
        ],
      };
    }
    case 'FLOW_REGION_INVALID':
      return {
        title: 'The region is not usable for this flow',
        lines: ['Choose a valid region for the thread, then run again.'],
      };
    case 'FLOW_OUTPUTS_UNREPORTED':
      return {
        title: 'The flow finished but reported no outputs',
        lines: ['Its results cannot be listed. Ask the flow owner to check its output steps.'],
      };
    case 'FLOW_FAILED':
      return {
        title: 'The flow failed',
        lines: serverMessage ? [serverMessage] : ['A step failed. Open the run to see which one.'],
      };
    case 'FLOW_COLLECTION_REFUSED': {
      const input = text(field(details, 'input'));
      const reason = text(field(details, 'reason')) || serverMessage;
      return {
        title: 'The files chosen for this input cannot be read together',
        lines: [
          input ? `Input "${input}": ${reason}` : reason,
          'Change the selection in the data step, then run again.',
        ].filter(Boolean),
      };
    }
    case 'FLOW_COLLECTION_RESOURCE_REFUSED': {
      const index = field(details, 'index');
      const reason = text(field(details, 'reason')) || serverMessage;
      const which = typeof index === 'number' ? `File ${index + 1}` : 'One of the files';
      return {
        title: 'One of the files cannot be used',
        lines: [`${which}: ${reason}`, 'Deselect it in the data step, then run again.'].filter(
          Boolean,
        ),
      };
    }
    case 'FLOW_STAGING_UNRESOLVED':
    case 'INPUT_STAGING_UNRESOLVED':
      return stagingMessage(code, serverMessage, details);
    case 'FLOW_SECRET_MISSING': {
      const named = list(field(details, 'secrets')).map((s) => {
        const d = asDetails(s);
        return { name: text(d.name), fields: list(d.fields).map(text) };
      });
      const secrets = named.map((s) =>
        s.fields.length > 0 ? `${s.name} (${s.fields.join(', ')})` : s.name,
      );
      // One missing credential can be added with its form prefilled.
      const only = named.length === 1 && named[0]?.name ? named[0] : null;
      return {
        title: 'This flow needs credentials you have not saved',
        lines: ['Save these under Saved credentials, then run again.', ...secrets],
        action: only
          ? { label: 'Add this credential', to: credentialsLink(only.name, only.fields) }
          : { label: 'Open Saved credentials', to: SAVED_CREDENTIALS_ROUTE },
      };
    }
    case 'TAPIS_WORKFLOW_SUBMISSION_FAILED':
      // Nothing from the computing service is passed on: only the code, for a project contact.
      return {
        title: 'The computing service did not accept the run',
        lines: [
          'Try again. If it fails again, pass the code TAPIS_WORKFLOW_SUBMISSION_FAILED to your project contact.',
        ],
      };
    case 'FLOW_SECRET_CHANGED': {
      const name = text(field(details, 'name'));
      return {
        title: 'A saved credential changed',
        lines: [
          `${name ? `The credential "${name}"` : 'A credential'} changed after this run was planned. Press Run again.`,
        ],
      };
    }
    case 'PIECE_OWNER_CREDENTIAL_MISSING':
      return {
        title: 'The piece owner has not provided a credential',
        lines: [
          'A step of this flow loads its code with a credential the piece owner provides, and the owner has not provided it yet.',
          'You do not need to save anything. Ask the owner of the piece, then run again.',
        ],
      };
    case 'PIECE_OWNER_CREDENTIAL_EXPIRED':
      return {
        title: "The piece owner's credential no longer works",
        lines: [
          'The credential the piece owner provided has expired or was refused. The owner must replace it.',
          'You do not need to save anything. Ask the owner of the piece, then run again.',
        ],
      };
    case 'PIECE_OWNER_CREDENTIAL_CHANGED':
    case 'PIECE_OWNER_APPROVAL_CHANGED':
      return {
        title: 'A step changed after this run was planned',
        lines: [
          "The piece or the piece owner's credential changed after this run was planned. Press Run again.",
        ],
      };
    case 'PIECE_OWNER_PIECE_NOT_APPROVED':
    case 'PIECE_OWNER_REPOSITORY_MISMATCH':
      return {
        title: "A step cannot use the piece owner's credential",
        lines: [
          'The piece is not approved as it is now, or its code is not in the repository the credential is for. Ask the owner of the piece to fix it.',
        ],
      };
    case 'SECRET_NAME_BOTH_SOURCES':
      return {
        title: 'This flow uses one credential name two ways',
        lines: [
          'Two pieces use the same credential name, one from you and one from its owner. Ask the flow owner to fix it.',
        ],
      };
    case 'SECRET_PIECE_UNSUPPORTED': {
      const step = text(field(details, 'step'));
      return {
        title: 'A step cannot use saved credentials',
        lines: [
          `${step ? `Step ${step}` : 'A step'} needs a credential but its piece cannot receive one. Ask the flow owner to fix it.`,
        ],
      };
    }
    case 'SECRET_PIECE_NOT_TRUSTED': {
      const step = text(field(details, 'step'));
      return {
        title: 'A step is not approved to use saved credentials',
        lines: [
          `${step ? `Step ${step}` : 'A step'} needs a credential, and its piece has not been approved by an administrator to receive one.`,
        ],
      };
    }
    case 'FLOW_NOT_AWAITING_EDIT':
      return {
        title: 'This run is not waiting for an edit',
        lines: ['It may already have continued, or been cancelled. Refresh the run to see.'],
      };
    case 'FLOW_RESUME_NOT_YOURS':
    case 'RUN_RESUME_FORBIDDEN':
      return {
        title: 'Only the user who started this run can continue it',
        lines: ['You can watch the run, but the edit and the continue button are theirs.'],
      };
    case 'FLOW_REPLACEMENT_INVALID':
    case 'FLOW_REPLACEMENT_NOT_EDITABLE':
      return {
        title: 'That is not the file this run stopped for',
        lines: [
          'Upload the edited copy of the file shown above, one file only.',
          ...(serverMessage ? [serverMessage] : []),
        ],
      };
    case 'FLOW_REPLACEMENT_REFUSED':
      return {
        title: 'The edited file was refused',
        lines: [
          'It must be a file in the data catalog, uploaded from this page.',
          ...(serverMessage ? [serverMessage] : []),
        ],
      };
    case 'FLOW_RESUME_VALUE_REFUSED':
    case 'FLOW_RESUME_ARGUMENT_CLASH':
      return {
        title: 'The run cannot be continued safely',
        lines: [
          'Something the first part reported cannot be passed on. Cancel the run and run the flow again.',
        ],
      };
    case 'FLOW_RESUME_VALUE_MISSING':
      return {
        title: 'The first part of the run did not leave what the rest needs',
        lines: ['The run cannot continue. Cancel it and run the flow again.'],
      };
    case 'GATHER_RESOURCE_NEEDS_LOGIN':
    case 'GATHER_FILE_INVALID':
    case 'GATHER_ADDRESS_REFUSED':
    case 'GATHER_TOO_LARGE':
    case 'GATHER_RESOURCE_FAILED':
    case 'GATHER_STAGING_FAILED':
      return gatherMessage(code, serverMessage, details);
    case 'INVALID_PARAMETERS': {
      // The adapter's answer when a setting is missing or has the wrong form.
      const wrong = Object.entries(asDetails(field(details, 'parameters'))).map(([name, why]) => {
        const reason = text(why);
        const label = nodeSettingLabel(name, nodeNames);
        return reason ? `${label}: ${reason}` : label;
      });
      if (wrong.length === 0) return null;
      return {
        title: 'A setting of this flow is missing or not usable',
        lines: ['Correct these in the Settings step, save, then run again.', ...wrong],
      };
    }
    case 'RUN_GROUP_NOT_MEMBER':
    case 'RUN_GROUP_NO_ACCESS':
      return runGroupRefusal(error);
    default:
      return null;
  }
}

/** The message as one string, for the places that show a single line of error. */
export function flowErrorText(message: FlowErrorMessage): string {
  return [message.title, ...message.lines].join(' ');
}
