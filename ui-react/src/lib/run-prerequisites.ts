/**
 * What the signed-in user needs before a run can execute: the SVO adapter's
 * `GET /run-prerequisites`, through the Ensemble Manager's allowlisted forward
 * (`/v1/adapter/...`), asked as the user.
 *
 * - `system_access`: Tapis can sign in to the execution system (Lonestar6) as the
 *   user. A new TACC account is refused until its access there is set up.
 * - `scratch_folder`: the user's scratch folder there is known. A run of a flow
 *   keeps its files in it, and the adapter learns it from an earlier job.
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
   * Looked up by `id`, never by position. Known ids are `system_access` (ok, rejected,
   * unknown) and `scratch_folder` (ok, missing, not_checked); any other id or status
   * is ignored, so the adapter can add one without breaking this page.
   */
  checks: { id: string; status: string }[];
}

/** What to tell the user, or null when nothing needs saying. */
export interface RunPrerequisiteProblem {
  title: string;
  lines: string[];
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
  if (status(prerequisites, 'system_access') === 'rejected') {
    const allocation = prerequisites.allocation;
    const ask = prerequisites.contact ? `ask ${prerequisites.contact}` : 'ask your project contact';
    const Ask = ask.charAt(0).toUpperCase() + ask.slice(1);
    return {
      title: `Tapis could not sign in to ${label} as you`,
      lines: [
        allocation
          ? `Runs execute on ${label} and are charged to the ${allocation} allocation. This usually means TACC has not finished setting up your ${label} access.`
          : `Runs execute on ${label}. This usually means TACC has not finished setting up your ${label} access.`,
        allocation
          ? `If you are not on ${allocation}, ${ask} to add you. Access can take a few hours after you are added; then check again.`
          : `${Ask} for access. It can take a few hours to be set up; then check again.`,
      ],
    };
  }
  if (needsRunFolder && status(prerequisites, 'scratch_folder') === 'missing') {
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
