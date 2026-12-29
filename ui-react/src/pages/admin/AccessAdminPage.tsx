import { Alert } from '@/components/ui/alert';
import { useCatalogAccess } from '@/hooks/useCatalogAccess';
import { useRunGroupAccess } from '@/hooks/useRunGroupAccess';

import { CatalogAccessPage } from './CatalogAccessPage';
import { RunAccessSection } from './RunAccessSection';

/**
 * The "Access" page: catalog access (CKAN organisations the person administers) and
 * run access (the run group, for its owner and admins). Each section shows only to
 * the people who can act on it; CKAN and Tapis enforce every change.
 */
export function AccessAdminPage() {
  const catalog = useCatalogAccess();
  const run = useRunGroupAccess();

  // The catalog section stays while it loads or has an error to show (with Retry);
  // it goes only once the catalog says the person manages no organisation.
  const catalogPending = catalog.orgs === null && (catalog.orgsLoading || !!catalog.orgsError);
  const showCatalog =
    catalogPending || !!catalog.orgsError || (catalog.orgs !== null && catalog.orgs.length > 0);
  const role = run.state?.role;
  // A failed read is shown (not hidden), so "not available yet" or a retry is visible.
  const showRun = role === 'owner' || role === 'admin' || run.error !== null;
  const runPending = run.loading && run.state === null;
  const settled = !catalogPending && !runPending;

  return (
    <div className="mx-auto max-w-3xl space-y-10 p-6">
      <header className="space-y-1">
        <h1 className="text-2xl font-semibold">Access</h1>
        <p className="text-sm text-muted-foreground">
          Manage who can use the catalog and who can run workflows.
        </p>
      </header>

      {showCatalog && <CatalogAccessPage access={catalog} />}
      {showRun && <RunAccessSection access={run} />}

      {!showCatalog && !showRun && settled && (
        <Alert variant="warning" data-testid="manages-nothing-anywhere">
          You do not manage catalog access or run access. If you expected to, sign in again.
        </Alert>
      )}
      {!showCatalog && !showRun && !settled && (
        <p className="text-sm text-muted-foreground" role="status">
          Checking your access…
        </p>
      )}
    </div>
  );
}
