/**
 * The signed-in user's own saved credentials, kept by the SVO adapter and reached
 * through the Ensemble Manager's `/secrets` routes.
 *
 * A value is sent once with `PUT` and never comes back: the adapter answers
 * with field names only. Nothing here logs, caches or echoes a value, and no
 * thrown message is built from the server's text, so a value cannot leak
 * through an error.
 */
import { getEnsembleManagerApiUrl } from '@/lib/config';
import { getAccessToken } from '@/lib/auth/token-store';

export interface UserSecret {
  name: string;
  fields: string[];
  version?: number;
  created_at?: string;
  updated_at?: string;
  last_used_at?: string | null;
}

export const NAME_PATTERN = /^[a-z0-9_-]{1,64}$/;
export const FIELD_PATTERN = /^[a-z0-9_]{1,32}$/;
export const MAX_FIELDS = 16;
export const MAX_BYTES = 4096;

/** A refused credential call, with a sentence fit to show the user. */
export class UserSecretError extends Error {
  readonly status: number;
  readonly code?: string;
  constructor(status: number, message: string, code?: string) {
    super(message);
    this.name = 'UserSecretError';
    this.status = status;
    this.code = code;
  }
}

const MESSAGES: Record<string, string> = {
  PIECE_OWNER_CONFIRMATION_REQUIRED:
    'Confirm that the token is fine-grained, read-only on contents, limited to this repository and has an expiry date.',
  PIECE_OWNER_ACKNOWLEDGEMENT_REQUIRED:
    'Acknowledge that anyone who runs your approved pieces could obtain this token.',
  PIECE_OWNER_TOKEN_CLASSIC:
    'That is a classic GitHub token, which cannot be limited to one repository or to read-only access. Create a fine-grained token for this repository and paste that instead.',
  PIECE_OWNER_TOKEN_INVALID:
    'That does not look like a GitHub token. Paste the token and try again.',
  PIECE_OWNER_TOKEN_REJECTED:
    'GitHub did not accept the token for this repository. It may be wrong, expired, or not allowed to read this repository.',
  PIECE_OWNER_CREDENTIAL_IN_USE:
    'Runs are using this credential right now. Delete it when they have finished, or revoke it to stop them using it now.',
  PIECE_PROVENANCE_UNAVAILABLE: 'GitHub could not be reached. Try again in a moment.',
  PIECE_REPOSITORY_INVALID: 'Write the repository as owner/name.',
  TAPIS_AUTH_REQUIRED: 'Your sign-in has expired. Sign in again, then try once more.',
  SECRETS_NOT_CONFIGURED: 'Saved credentials are not available on this server yet.',
  SECRET_LOCKED_BY_RUN: 'You have a run in progress. Change this credential when it has finished.',
  SECRET_RATE_LIMITED:
    'You have changed credentials too many times. Wait a few minutes, then try again.',
  SECRET_NOT_FOUND: 'That credential no longer exists.',
  SECRET_INVALID: 'The credential was not accepted. Check the name and the fields.',
};

function messageFor(status: number, code?: string): string {
  if (code && MESSAGES[code]) return MESSAGES[code];
  if (status === 401) return MESSAGES.TAPIS_AUTH_REQUIRED!;
  if (status === 404) return MESSAGES.SECRET_NOT_FOUND!;
  if (status === 409) return MESSAGES.SECRET_LOCKED_BY_RUN!;
  if (status === 422) return MESSAGES.SECRET_INVALID!;
  if (status === 429) return MESSAGES.SECRET_RATE_LIMITED!;
  if (status === 503) return MESSAGES.SECRETS_NOT_CONFIGURED!;
  return 'Saved credentials could not be reached. Try again in a moment.';
}

async function refusal(resp: Response): Promise<UserSecretError> {
  const body = (await resp.json().catch(() => undefined)) as
    | { code?: unknown; detail?: { code?: unknown } | unknown }
    | undefined;
  const nested = body?.detail && typeof body.detail === 'object' ? body.detail : undefined;
  const raw = (nested as { code?: unknown } | undefined)?.code ?? body?.code;
  const code = typeof raw === 'string' ? raw : undefined;
  return new UserSecretError(resp.status, messageFor(resp.status, code), code);
}

async function call(path: string, init: RequestInit = {}): Promise<Response> {
  const base = getEnsembleManagerApiUrl();
  if (!base) throw new UserSecretError(0, MESSAGES.SECRETS_NOT_CONFIGURED!);
  const token = getAccessToken();
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (init.body) headers['Content-Type'] = 'application/json';
  let resp: Response;
  try {
    resp = await fetch(`${base}${path}`, { ...init, headers, cache: 'no-store' });
  } catch {
    throw new UserSecretError(0, messageFor(0));
  }
  if (!resp.ok) throw await refusal(resp);
  return resp;
}

export async function listUserSecrets(): Promise<UserSecret[]> {
  const resp = await call('/secrets');
  const body = (await resp.json()) as unknown;
  return Array.isArray(body) ? (body as UserSecret[]) : [];
}

/** Store or replace `name`. Resolves with field names only. */
export async function saveUserSecret(
  name: string,
  fields: Record<string, string>,
): Promise<UserSecret> {
  const resp = await call(`/secrets/${encodeURIComponent(name)}`, {
    method: 'PUT',
    body: JSON.stringify({ fields }),
  });
  return (await resp.json()) as UserSecret;
}

export async function deleteUserSecret(name: string): Promise<void> {
  await call(`/secrets/${encodeURIComponent(name)}`, { method: 'DELETE' });
}

/** The first rule a credential breaks, as a sentence, or null when it is fine. */
/**
 * What may be wrong with a typed value, shown under its box, or null. Spaces at
 * either end are removed when the value is saved; quote marks are kept (a value
 * may hold them), but usually come from copying a key out of a config file.
 */
export function credentialValueWarning(value: string): string | null {
  if (value === '') return null;
  if (value !== value.trim()) {
    return 'This value starts or ends with a space. Spaces at either end are removed when it is saved.';
  }
  if (/^["'`]|["'`]$/.test(value)) {
    return 'This value starts or ends with a quote mark. Remove it unless the quote is part of the value.';
  }
  return null;
}

export function validateUserSecret(
  name: string,
  fields: Array<{ name: string; value: string }>,
): string | null {
  if (!NAME_PATTERN.test(name)) {
    return 'The name must be 1 to 64 characters: lowercase letters, digits, hyphen or underscore.';
  }
  if (fields.length === 0) return 'Add at least one field.';
  if (fields.length > MAX_FIELDS) return `A credential can have at most ${MAX_FIELDS} fields.`;
  const seen = new Set<string>();
  for (const f of fields) {
    if (!FIELD_PATTERN.test(f.name)) {
      return 'Field names must be 1 to 32 characters: lowercase letters, digits or underscore.';
    }
    if (seen.has(f.name)) return 'Each field name can be used only once.';
    seen.add(f.name);
    if (f.value.trim() === '') return `Enter a value for "${f.name}".`;
  }
  const bytes = fields.reduce(
    (n, f) =>
      n + new TextEncoder().encode(f.name).length + new TextEncoder().encode(f.value).length,
    0,
  );
  if (bytes > MAX_BYTES) return `A credential can hold at most ${MAX_BYTES} bytes in total.`;
  return null;
}

/** The first real use: the model server the sensemaking flows call. */
export const MODEL_SERVER_PRESET = {
  name: 'model_server',
  fields: ['api_key', 'chat_base_url', 'embedding_base_url'],
};

// --- Credentials a piece owner provides for the repository their pieces' code is in -----

/** How close a stored credential is to its expiry. The warning is shown in DYNAMO only. */
export type ExpiryWarning = 'expires_soon' | 'expires_today' | 'expired';

export interface PieceOwnerCredential {
  name: string;
  repository: string;
  fields: string[];
  version?: number;
  created_at?: string;
  updated_at?: string;
  last_used_at?: string | null;
  expires_at?: string | null;
  expires_in_days?: number | null;
  expired?: boolean;
  expiry_warning?: ExpiryWarning | null;
  /** Runs, by anyone, still using it. A count only. */
  active_runs?: number;
  /** Present on a single credential: when it was handed to a step. No runner identity. */
  issued?: Array<{ run_id: string | null; at: string | null; version: number | null }>;
  issued_count?: number;
}

export const REPOSITORY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/;
export const DEFAULT_PIECE_CREDENTIAL_NAME = 'github_read';

/** A pasted GitHub URL or `owner/name`, as `owner/name`, or '' when it is neither. */
export function normalizeRepositoryText(text: string): string {
  const trimmed = text
    .trim()
    .replace(/\/+$/, '')
    .replace(/\.git$/, '');
  const match = /^https:\/\/github\.com\/([^/]+\/[^/]+)$/.exec(trimmed);
  const candidate = match ? match[1]! : trimmed;
  return REPOSITORY_PATTERN.test(candidate) ? candidate : '';
}

/** What the owner is told about a credential's expiry, or null when there is nothing to say. */
export function expiryNotice(credential: {
  expiry_warning?: ExpiryWarning | null;
  expires_in_days?: number | null;
}): string | null {
  switch (credential.expiry_warning) {
    case 'expired':
      return 'This token has expired. Runs of your pieces fail until you replace it.';
    case 'expires_today':
      return 'This token expires today. Replace it now, or runs of your pieces will fail.';
    case 'expires_soon': {
      const days = credential.expires_in_days ?? 0;
      return `This token expires in ${days} day${days === 1 ? '' : 's'}. Replace it before then.`;
    }
    default:
      return null;
  }
}

const pieceCredentialPath = (repository: string, name: string) => {
  const [owner = '', repo = ''] = repository.split('/');
  return `/piece-secrets/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${encodeURIComponent(name)}`;
};

export async function listPieceOwnerCredentials(): Promise<PieceOwnerCredential[]> {
  const body = (await (await call('/piece-secrets')).json()) as unknown;
  return Array.isArray(body) ? (body as PieceOwnerCredential[]) : [];
}

export async function getPieceOwnerCredential(
  repository: string,
  name: string,
): Promise<PieceOwnerCredential> {
  return (await (await call(pieceCredentialPath(repository, name))).json()) as PieceOwnerCredential;
}

/**
 * Store or replace the credential for `repository`. The token is sent once and never comes back.
 * `readOnlyConfirmed` is the owner's confirmation that it is read-only (asked every time);
 * `acknowledged` is the one-time acknowledgement on first store.
 */
export async function savePieceOwnerCredential(
  repository: string,
  name: string,
  token: string,
  confirm: { readOnlyConfirmed: boolean; acknowledged: boolean },
): Promise<PieceOwnerCredential> {
  const resp = await call(pieceCredentialPath(repository, name), {
    method: 'PUT',
    body: JSON.stringify({
      fields: { token: token.trim() },
      read_only_confirmed: confirm.readOnlyConfirmed,
      acknowledged: confirm.acknowledged,
    }),
  });
  return (await resp.json()) as PieceOwnerCredential;
}

/**
 * Delete the credential. With `revoke` it is deleted even while runs are using it (their steps
 * then fail), for a token that may have leaked; without it the server refuses while any run is
 * bound to it.
 */
export async function deletePieceOwnerCredential(
  repository: string,
  name: string,
  options: { revoke?: boolean } = {},
): Promise<void> {
  const query = options.revoke ? '?revoke=true' : '';
  await call(`${pieceCredentialPath(repository, name)}${query}`, { method: 'DELETE' });
}
