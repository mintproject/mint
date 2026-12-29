/**
 * What the signed-in user needs before a run can execute: the SVO adapter's
 * `GET /run-prerequisites`, through the Ensemble Manager's allowlisted forward
 * (`/v1/adapter/...`), asked as the user.
 *
 * - `system_access`: Tapis can sign in to the execution system (Lonestar6) as the
 *   user. A new TACC account is refused until its access there is set up.
 * - `scratch_folder`: the user's scratch folder there is known. A run of a flow
 *   keeps its files in it, and the adapter learns it from an earlier job, or from
 *   a one-minute setup job it submits as the user when they ask (`setUpScratchFolder`).
 *
 * A courtesy check, like flow availability: submit refuses a run that cannot go
 * all the same. Every way this check can fail (no token, no Ensemble Manager, a
 * network error, an adapter without the route, a malformed answer) yields `null`,
 * and the caller shows nothing.
 */
import { getEnsembleManagerApiUrl } from './config';

export interface RunPrerequisites {
  system: string;
  /** The name a person knows the system by, such as Lonestar6. */
  system_label: string;
  /** The allocation runs are charged to: stated by the adapter, not checked. */
  allocation: string;
  /** Who to ask for access, such as a support address; empty when not set. */
  contact: string;
  /** Every check is ok. About the account, not one run: see `runPrerequisiteProblem`. */
  ready: boolean;
  /**
   * Whether the adapter can set up the scratch folder on request. An adapter that
   * predates the setup, or sends anything else, counts as `off`.
   */
  scratch_setup: 'available' | 'off';
  /** The Tapis Workflows group runs submit under; empty from an adapter that predates it. */
  run_group: string;
  /**
   * Looked up by `id`, never by position. Known ids are `system_access` (ok, rejected,
   * unknown), `scratch_folder` (ok, missing, not_checked) and `run_group` (ok,
   * not_member, no_access, unknown); any other id or status
   * is ignored, so the adapter can add one without breaking this page.
   */
  checks: { id: string; status: string }[];
}

/** What to tell the user, or null when nothing needs saying. */
export interface RunPrerequisiteProblem {
  title: string;
  lines: string[];
  /** The user can fix this by asking the adapter to set up their scratch folder. */
  canSetUp?: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isPrerequisites(value: unknown): value is RunPrerequisites {
  return (
    isRecord(value) &&
    typeof value.system === 'string' &&
    typeof value.ready === 'boolean' &&
    Array.isArray(value.checks) &&
    value.checks.every(
      (check) =>
        isRecord(check) && typeof check.id === 'string' && typeof check.status === 'string',
    )
  );
}

async function requestRunPrerequisites(
  base: string,
  token: string,
): Promise<RunPrerequisites | null> {
  try {
    const response = await fetch(`${base}/adapter/run-prerequisites`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!response.ok) return null;
    const json: unknown = await response.json().catch(() => null);
    if (!isPrerequisites(json)) return null;
    return {
      ...json,
      system_label: typeof json.system_label === 'string' ? json.system_label : json.system,
      allocation: typeof json.allocation === 'string' ? json.allocation : '',
      contact: typeof json.contact === 'string' ? json.contact : '',
      scratch_setup: json.scratch_setup === 'available' ? 'available' : 'off',
      run_group: typeof json.run_group === 'string' ? json.run_group : '',
    };
  } catch {
    return null;
  }
}

/** How long one answer serves every page that asks: each check costs the adapter
 * a Tapis login on the computing system, so two steps a few seconds apart, or a
 * double render, share one. */
export const RUN_PREREQUISITES_REUSE_MS = 30_000;

let shared: { key: string; at: number; answer: Promise<RunPrerequisites | null> } | null = null;

/**
 * The adapter's answer for this token, or null. An answer asked for in the last
 * `RUN_PREREQUISITES_REUSE_MS` (or still on its way) is reused unless `fresh` is
 * set, as for the user's own Check again.
 */
export function fetchRunPrerequisites(
  token: string | null,
  options: { fresh?: boolean } = {},
): Promise<RunPrerequisites | null> {
  const base = getEnsembleManagerApiUrl();
  if (!base || !token) return Promise.resolve(null);
  const key = `${base}\n${token}`;
  const now = Date.now();
  if (!options.fresh && shared?.key === key && now - shared.at < RUN_PREREQUISITES_REUSE_MS) {
    return shared.answer;
  }
  shared = { key, at: now, answer: requestRunPrerequisites(base, token) };
  return shared.answer;
}

/** Forget the shared answer (tests, and a sign-out). */
export function resetRunPrerequisitesCache(): void {
  shared = null;
}

/** "ask dso@tacc.utexas.edu", or "ask your project contact" when none is set. */
function askContact(contact: string | undefined): string {
  return contact ? `ask ${contact}` : 'ask your project contact';
}

function status(prerequisites: RunPrerequisites, id: string): string | undefined {
  return prerequisites.checks.find((check) => check.id === id)?.status;
}

/**
 * The first thing the user must do before their run can execute, or null.
 *
 * `needsRunFolder`: whether the run includes a flow, which keeps its files in the
 * user's scratch folder. Other models do not need it, so a missing folder is not
 * mentioned for them. An `unknown` answer says nothing: the check could not tell.
 */
export function runPrerequisiteProblem(
  prerequisites: RunPrerequisites | null,
  needsRunFolder: boolean,
): RunPrerequisiteProblem | null {
  if (!prerequisites || prerequisites.ready) return null;
  const label = prerequisites.system_label || prerequisites.system;
  // Every run submits under the run group, so this is not gated on `needsRunFolder`.
  const group = status(prerequisites, 'run_group');
  if (group === 'not_member' || group === 'no_access') {
    const title = 'You cannot run workflows yet';
    const contact = prerequisites.contact || 'your project contact';
    if (group === 'not_member') {
      return {
        title,
        lines: [
          `You are not in ${prerequisites.run_group ? `the run group ${prerequisites.run_group}` : 'the run group'}. Ask a DYNAMO admin to add you.`,
          `Or write to ${contact}.`,
        ],
      };
    }
    // Only Tapis's wording separates this from not_member, so the copy covers both.
    return {
      title,
      lines: [
        `You are not in ${prerequisites.run_group ? `the run group ${prerequisites.run_group}` : 'the run group'}, or your account cannot use Tapis Workflows.`,
        `Ask a DYNAMO admin, or write to ${contact}.`,
      ],
    };
  }
  if (status(prerequisites, 'system_access') === 'rejected') {
    const allocation = prerequisites.allocation;
    const ask = askContact(prerequisites.contact);
    const Ask = ask.charAt(0).toUpperCase() + ask.slice(1);
    return {
      title: `Tapis could not sign in to ${label} as you`,
      // Tapis gives the same answer when the user is on the allocation but has no keys for the
      // system yet, so the copy covers both cases and never tells such a user to ask to be added.
      lines: allocation
        ? [
            `Runs execute on ${label} and are charged to the ${allocation} allocation.`,
            `If you are on ${allocation}, your ${label} keys are probably not set up yet: ${ask} to set them up, then check again.`,
            `If you are not on ${allocation}, ${ask} to add you. Access can take a few hours after you are added; then check again.`,
          ]
        : [
            `Runs execute on ${label}.`,
            `${Ask} to check your ${label} access and set up your keys. It can take a few hours; then check again.`,
          ],
    };
  }
  if (needsRunFolder && status(prerequisites, 'scratch_folder') === 'missing') {
    if (prerequisites.scratch_setup === 'available') {
      return {
        title: `We need to find your ${label} scratch folder`,
        lines: [
          'Set it up once: DYNAMO submits a one-minute job named dynamo-scratch-setup as you and cancels it straight away.',
        ],
        canSetUp: true,
      };
    }
    return {
      title: `We cannot find your ${label} scratch folder yet`,
      lines: [
        `A run of a flow keeps its files in your ${label} scratch folder, and we learn where it is from a job you have run there.`,
        `Run any job on ${label} once, then check again.`,
      ],
    };
  }
  return null;
}

/** The outcome of asking the adapter to set up the scratch folder. */
export type ScratchSetupResult = { ok: true } | { ok: false; message: RunPrerequisiteProblem };

/** The fields of the adapter's error body this page reads. Raw text is never shown. */
async function errorDetail(
  response: Response,
): Promise<{ code?: string; reason?: string; retryAfterSeconds?: number }> {
  const json: unknown = await response.json().catch(() => null);
  const detail = isRecord(json) ? json.detail : null;
  if (!isRecord(detail)) return {};
  return {
    code: typeof detail.code === 'string' ? detail.code : undefined,
    reason: typeof detail.reason === 'string' ? detail.reason : undefined,
    retryAfterSeconds:
      typeof detail.retry_after_seconds === 'number' ? detail.retry_after_seconds : undefined,
  };
}

function setUpFailure(
  prerequisites: RunPrerequisites | null,
  status: number,
  detail: { code?: string; reason?: string; retryAfterSeconds?: number },
): RunPrerequisiteProblem {
  const label = prerequisites?.system_label || prerequisites?.system || 'Lonestar6';
  const ask = askContact(prerequisites?.contact);
  if (
    status === 403 &&
    (detail.code === 'SYSTEM_ACCESS_REJECTED' || detail.reason === 'system_access_rejected')
  ) {
    return {
      title: `Tapis could not sign in to ${label} as you`,
      lines: [
        `Your ${label} keys may not be set up yet, or TACC has not finished setting up your access. ${
          ask.charAt(0).toUpperCase() + ask.slice(1)
        } to set them up, then check again.`,
      ],
    };
  }
  if (
    status === 404 ||
    status === 503 ||
    detail.code === 'SCRATCH_SETUP_OFF' ||
    detail.code === 'SCRATCH_SETUP_UNAVAILABLE'
  ) {
    return {
      title: 'Workspace setup is not available right now',
      lines: [`Run any job on ${label} once, then check again.`],
    };
  }
  if (status === 429) {
    const minutes = Math.max(1, Math.ceil((detail.retryAfterSeconds ?? 0) / 60));
    return {
      title: 'Workspace setup failed a moment ago',
      lines: [`Try again in ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}.`],
    };
  }
  return {
    title: `We could not set up your ${label} workspace`,
    lines: [`Try again in a few minutes. If it fails again, ${ask}.`],
  };
}

/**
 * Ask the adapter to set up the user's scratch folder: it submits a one-minute job
 * as the user, reads the folder off it and cancels it, which can take about 20
 * seconds. `prerequisites` (the last answer) only supplies the system name and
 * contact for the failure copy. Never throws: every failure is a message to show.
 * The shared answer is dropped on success, so the next check sees the new folder.
 */
export async function setUpScratchFolder(
  token: string | null,
  prerequisites: RunPrerequisites | null = null,
): Promise<ScratchSetupResult> {
  const base = getEnsembleManagerApiUrl();
  if (!base || !token) return { ok: false, message: setUpFailure(prerequisites, 0, {}) };
  try {
    const response = await fetch(`${base}/adapter/run-prerequisites/scratch-folder`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
    if (response.ok) {
      resetRunPrerequisitesCache();
      return { ok: true };
    }
    const detail = await errorDetail(response);
    return { ok: false, message: setUpFailure(prerequisites, response.status, detail) };
  } catch {
    return { ok: false, message: setUpFailure(prerequisites, 0, {}) };
  }
}
