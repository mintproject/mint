// Single source of truth for the runtime configuration shape, across every
// deployment target.
//
// Two invocation modes:
//
//   node scripts/generate-env-config.mjs
//     Vercel build mode. A no-op unless process.env.VERCEL is set; on Vercel it
//     rewrites dist/env-config.js from the project env vars, each falling back
//     to the defaults below, so only the values that differ (e.g.
//     AUTH_CLIENT_ID, AUTH_CALLBACK_ORIGIN) need to be set in project settings.
//
//   node scripts/generate-env-config.mjs <output-path>
//     Runtime mode. Writes to the given path unconditionally. Used by the
//     container entrypoint to generate env-config.js into the web root at
//     startup. Supplying an output path is itself the trigger — there is no
//     separate flag.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Returns the first non-empty value among the given env var names. */
function pick(env, ...names) {
  for (const name of names) {
    const value = env[name];
    if (value !== undefined && value !== '') return value;
  }
  return undefined;
}

/**
 * Builds the __MINT_CONFIG__ object from environment variables.
 * @param {Record<string, string | undefined>} env
 * @returns {Record<string, string | undefined>}
 */
export function buildEnvConfig(env = process.env) {
  // NOTE: these defaults intentionally DIFFER from public/env-config.js. They
  // target an in-cluster MINT deployment (*.mint.local); public/env-config.js
  // serves a developer's laptop, which is not in that cluster, and points at
  // TACC's publicly reachable endpoints instead. Keep the *shape* in step —
  // adding a key here means adding it there — but not the values.
  const config = /** @type {Record<string, string | undefined>} */ ({
    HASURA_ENDPOINT:
      pick(env, 'HASURA_ENDPOINT', 'VITE_HASURA_ENDPOINT') ??
      'http://graphql.mint.local/v1/graphql',
    AUTH_SERVER: pick(env, 'AUTH_SERVER', 'VITE_AUTH_SERVER') ?? 'https://portals.tapis.io',
    AUTH_CLIENT_ID: pick(env, 'AUTH_CLIENT_ID', 'VITE_AUTH_CLIENT_ID') ?? 'mint-localhost-3000',
    AUTH_REALM: pick(env, 'AUTH_REALM', 'VITE_AUTH_REALM') ?? '',
    AUTH_PROVIDER: pick(env, 'AUTH_PROVIDER', 'VITE_AUTH_PROVIDER') ?? 'tapis',
    GOOGLE_MAPS_KEY:
      pick(env, 'GOOGLE_MAPS_KEY', 'VITE_GOOGLE_MAPS_KEY') ??
      'AIzaSyDf8bXwyV7v9whOpZl64SRVWKdE6yBbt2k',
    DATA_CATALOG_API:
      pick(env, 'DATA_CATALOG_API', 'VITE_DATA_CATALOG_API') ?? 'https://ckan.tacc.utexas.edu',
    DATA_CATALOG_BROWSE_URL:
      pick(env, 'DATA_CATALOG_BROWSE_URL', 'VITE_DATA_CATALOG_BROWSE_URL') ??
      'https://ckan.tacc.utexas.edu',
    // Public base URL for the standalone semantic-search service. The UI
    // appends `/search`; local compose publishes it on port 8091.
    SEMANTIC_SEARCH_API:
      pick(env, 'SEMANTIC_SEARCH_API', 'VITE_SEMANTIC_SEARCH_API') ?? 'http://localhost:8091',
    // Browser-facing SVO adapter API. The local compose stack publishes it on
    // port 8090; deployments can omit it when stored region geometry is the
    // only spatial source available.
    SVO_ADAPTER_API: pick(env, 'SVO_ADAPTER_API', 'VITE_SVO_ADAPTER_API') ?? '',
    // The v2.0.0 model catalog REST API, version prefix included. The app reads
    // the catalog through Hasura; this base is for the routes Hasura cannot
    // serve — today the Tapis application proxy, which forwards the user's
    // token to Tapis so the browser needs no Tapis CORS grant.
    MODEL_CATALOG_API:
      pick(env, 'MODEL_CATALOG_API', 'VITE_MODEL_CATALOG_API') ??
      'http://api.models.mint.local/v2.0.0',
    // Which execution backend the deployment's Ensemble Manager runs, so the
    // app posts run submissions to the route that backend actually serves. It
    // is a property of that deployment, not a user choice: the chart configures
    // the Ensemble Manager and the UI from one value
    // (components.ensemble_manager.config.execution_engine.type), the way
    // ui-config.yaml already does for the legacy UI.
    //
    // 'localex' matches what the chart defaults the Ensemble Manager itself to
    // (components.ensemble_manager.config.execution_engine.type) and what the
    // legacy UI falls back to, so an unset value describes the same deployment
    // in all three places. A Tapis deployment — TACC's is one — must say so.
    EXECUTION_ENGINE: pick(env, 'EXECUTION_ENGINE', 'VITE_EXECUTION_ENGINE') ?? 'localex',
    // Which co-branding the chrome shows: 'tacc' for the TACC and UT Austin
    // strip, 'none' for no institutional logos. It names a preset in
    // src/lib/branding.ts; the logo files, links and alt text are not
    // configurable, so a deployment cannot ship the wrong alt text.
    //
    // 'none' by default. Only mint.tacc.utexas.edu may show UT's shield, and
    // every other deployment gets it wrong by forgetting to opt out — so the
    // opt-in is the one that must be written down.
    BRANDING: pick(env, 'BRANDING', 'VITE_BRANDING') ?? 'none',
    // Who a user asks for catalog access (an organisation to upload into). Shown
    // in the upload notice, as text and as a mailto: link, so it must be an email
    // address. The default is the DSO team's mailbox.
    SUPPORT_CONTACT: pick(env, 'SUPPORT_CONTACT', 'VITE_SUPPORT_CONTACT') ?? 'dso@tacc.utexas.edu',
  });

  // No sensible default — the ensemble manager is deployment-specific, and the
  // application's fallback logic depends on the key being absent rather than ''.
  const ensembleManager = pick(env, 'ENSEMBLE_MANAGER_API', 'VITE_ENSEMBLE_MANAGER_API');
  if (ensembleManager) config.ENSEMBLE_MANAGER_API = ensembleManager;

  // Adapter plan discovery is opt-in until the adapter output handoff is
  // enabled for the deployment. Keep the key absent by default so legacy
  // thread behavior remains unchanged.
  const svoAdapterEnabled = pick(env, 'SVO_ADAPTER_ENABLED', 'VITE_SVO_ADAPTER_ENABLED');
  if (svoAdapterEnabled) config.SVO_ADAPTER_ENABLED = svoAdapterEnabled;

  const callbackOrigin = pick(env, 'AUTH_CALLBACK_ORIGIN', 'VITE_AUTH_CALLBACK_ORIGIN');
  if (callbackOrigin) config.AUTH_CALLBACK_ORIGIN = callbackOrigin;

  const allowlist = pick(
    env,
    'AUTH_PREVIEW_ORIGIN_ALLOWLIST',
    'VITE_AUTH_PREVIEW_ORIGIN_ALLOWLIST',
  );
  if (allowlist) config.AUTH_PREVIEW_ORIGIN_ALLOWLIST = allowlist;

  const welcome = pick(env, 'WELCOME_MESSAGE', 'VITE_WELCOME_MESSAGE');
  if (welcome) config.WELCOME_MESSAGE = welcome;

  return config;
}

/** Renders the config object as an assignable env-config.js script. */
export function renderEnvConfig(config) {
  return (
    '// Generated by scripts/generate-env-config.mjs — do not edit.\n' +
    `window.__MINT_CONFIG__ = ${JSON.stringify(config, null, 2)};\n`
  );
}

function main(argv = process.argv.slice(2)) {
  // An explicit output path means runtime mode: write unconditionally.
  const explicitOutPath = argv[0];

  if (!explicitOutPath && !process.env.VERCEL) {
    console.log(
      '[generate-env-config] VERCEL not set; leaving the existing dist/env-config.js untouched.',
    );
    return;
  }
  const config = buildEnvConfig(process.env);
  const outPath = explicitOutPath
    ? path.resolve(explicitOutPath)
    : path.join(process.cwd(), 'dist', 'env-config.js');
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, renderEnvConfig(config));
  console.log(
    `[generate-env-config] Wrote ${outPath} (AUTH_CLIENT_ID=${config.AUTH_CLIENT_ID}, ` +
      `AUTH_CALLBACK_ORIGIN=${config.AUTH_CALLBACK_ORIGIN ?? '(unset)'})`,
  );
}

// Only execute main() when run directly (node scripts/generate-env-config.mjs),
// not when imported by tests.
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main();
}
