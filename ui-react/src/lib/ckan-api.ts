/**
 * Shared plumbing for calling the data catalog's (CKAN's) action API from the
 * browser with the signed-in user's own Tapis token as a bearer credential.
 *
 * Uploads (`ckan-upload.ts`) use the small helpers. The access-admin module
 * (`ckan-admin.ts`) goes through {@link catalogRequest}, which adds client rules
 * for requests that change who may see data: no cache, no cookies, no redirects,
 * https only, and nothing sensitive logged.
 */
import { getAccessToken } from './auth/token-store';
import { getDataCatalogApiUrl } from './config';

export const UPLOAD_UNREACHABLE_MESSAGE =
  'Your browser could not send files to the catalog from this site.';

export type CatalogErrorKind = 'no_account' | 'refused' | 'unreachable' | 'failed';

/** A catalog call failed for a reason a person can act on. */
export class CatalogError extends Error {
  constructor(
    readonly kind: CatalogErrorKind,
    message: string,
    /** The HTTP status the catalog answered with, when it answered. */
    readonly status?: number,
  ) {
    super(message);
    this.name = 'CatalogError';
  }
}

export const NO_ACCOUNT_MESSAGE =
  'No catalog account has that username. Ask them to open Datasets, Upload in DYNAMO once, then try again.';
export const REFUSED_MESSAGE =
  'The catalog refused this change. Your session may have expired: sign in again. If it keeps happening, you may not manage this organisation.';

/** Any thrown value as a CatalogError (others become a plain `failed`). */
export function asCatalogError(err: unknown): CatalogError {
  if (err instanceof CatalogError) return err;
  return new CatalogError('failed', 'The catalog could not make this change.');
}

export function requireToken(unsigned: () => Error): string {
  const token = getAccessToken();
  if (!token) throw unsigned();
  return token;
}

export function actionUrl(action: string, query = ''): string {
  return `${getDataCatalogApiUrl()}/api/3/action/${action}${query}`;
}

/** The message CKAN gave for a failed action, or '' when it gave none. */
export function ckanMessage(body: unknown): string {
  const error = (body as { error?: Record<string, unknown> } | null)?.error;
  if (!error) return '';
  if (typeof error['message'] === 'string') return error['message'];
  const parts = Object.entries(error)
    .filter(([key]) => key !== '__type')
    .map(([key, value]) => `${key}: ${Array.isArray(value) ? value.join(', ') : String(value)}`);
  return parts.join('; ');
}

export interface CkanResult {
  success?: boolean;
  error?: Record<string, unknown>;
  result?: { id?: string; name?: string; url?: string };
}

export function parseJson<T = CkanResult>(text: string): T | null {
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

/**
 * A failed catalog answer as an error. Chosen by HTTP status, CKAN's `error.__type`
 * and the field a validation error names, never by the wording of its message.
 */
export function parseCatalogError(status: number, body: unknown): CatalogError {
  const error = (body as { error?: Record<string, unknown> } | null)?.error;
  const type = typeof error?.['__type'] === 'string' ? error['__type'] : '';
  if (status === 401 || status === 403 || type === 'Authorization Error') {
    return new CatalogError('refused', REFUSED_MESSAGE, status);
  }
  if (status === 404 || type === 'Not Found Error') {
    return new CatalogError('no_account', NO_ACCOUNT_MESSAGE, status);
  }
  if (type === 'Validation Error' && error && 'username' in error) {
    return new CatalogError('no_account', NO_ACCOUNT_MESSAGE, status);
  }
  return new CatalogError(
    'failed',
    `The catalog could not make this change (status ${status}).`,
    status,
  );
}

/** The catalog address must be https, except for a local one used in development. */
function assertSecureCatalog(base: string): void {
  let url: URL | null = null;
  try {
    url = new URL(base);
  } catch {
    url = null;
  }
  const local = url?.hostname === 'localhost' || url?.hostname === '127.0.0.1';
  if (!url || (url.protocol !== 'https:' && !(local && url.protocol === 'http:'))) {
    throw new CatalogError(
      'failed',
      'The catalog address is not secure (https), so DYNAMO will not send your sign-in to it.',
    );
  }
}

/**
 * One catalog action as the signed-in user, returning CKAN's `result`.
 *
 * Every request: bearer token, `no-store`, no cookies, and a redirect is an error
 * (so the token is never forwarded). The token and response bodies are not logged.
 */
export async function catalogRequest<T = unknown>(
  action: string,
  options: { query?: Record<string, string>; body?: unknown } = {},
): Promise<T> {
  const token = requireToken(() => new CatalogError('refused', REFUSED_MESSAGE));
  assertSecureCatalog(getDataCatalogApiUrl());
  const query = options.query ? `?${new URLSearchParams(options.query).toString()}` : '';
  const post = options.body !== undefined;
  let resp: Response;
  try {
    resp = await fetch(actionUrl(action, query), {
      method: post ? 'POST' : 'GET',
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${token}`,
        ...(post ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(post ? { body: JSON.stringify(options.body) } : {}),
      cache: 'no-store',
      credentials: 'omit',
      redirect: 'error',
    });
  } catch {
    throw new CatalogError('unreachable', UPLOAD_UNREACHABLE_MESSAGE);
  }
  const body = parseJson<CkanResult & { result?: unknown }>(await resp.text().catch(() => ''));
  if (!resp.ok || !body || body.success === false) throw parseCatalogError(resp.status, body);
  return body.result as T;
}
