/**
 * The words a user sees when they delete a model configuration. They state the catalog's
 * delete rule (graphql_engine/metadata/tables.yaml, docs/runbook-catalog-ownership.md):
 * only the owner deletes, and not while the configuration has setups or a thread or run
 * uses it.
 */

/** Shown when Hasura removed no row. The reply does not say which rule refused it. */
export const DELETE_REFUSED_MESSAGE =
  'The model configuration was not deleted. Only its owner can delete it, and only when it ' +
  'has no setups and no thread or run uses it.';

export function deleteConfirmationText(label: string): string {
  return (
    `Delete ${label}? This removes its catalog metadata. ` +
    'The catalog refuses the delete while a thread or run uses it.'
  );
}
