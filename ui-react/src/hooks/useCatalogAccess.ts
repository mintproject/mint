import { useCallback, useEffect, useRef, useState } from 'react';

import { asCatalogError, type CatalogError } from '@/lib/ckan-api';
import {
  listAdministeredOrganizations,
  listOrganizationMembers,
  type AdministeredOrganization,
  type OrganizationRoster,
} from '@/lib/ckan-admin';

export interface CatalogAccess {
  /** The organisations the person administers; null until the first answer. */
  orgs: AdministeredOrganization[] | null;
  orgsError: CatalogError | null;
  orgsLoading: boolean;
  reloadOrgs: () => void;
  /** The chosen organisation's id, or ''. */
  organizationId: string;
  selectOrganization: (id: string) => void;
  /** The chosen organisation's members and parents; null until read. */
  roster: OrganizationRoster | null;
  rosterError: CatalogError | null;
  rosterLoading: boolean;
  reloadRoster: () => void;
  /** A change (or a check before it) is in flight. */
  busy: boolean;
  /** Why the last change failed; cleared by the next one. */
  actionError: CatalogError | null;
  clearActionError: () => void;
  /**
   * Run a change as the person. On success the member list is read again.
   * Resolves with the value, or `ok: false` after a failure (see `actionError`).
   */
  perform: <T>(
    change: () => Promise<T>,
    options?: { reload?: boolean },
  ) => Promise<{ ok: true; value: T } | { ok: false }>;
}

/**
 * State for the Catalog access page: the organisations, the chosen one with its
 * members, and the changes made to it. Only the newest request of each kind may
 * set state, so switching organisations quickly never shows the wrong list.
 */
export function useCatalogAccess(): CatalogAccess {
  const [orgs, setOrgs] = useState<AdministeredOrganization[] | null>(null);
  const [orgsError, setOrgsError] = useState<CatalogError | null>(null);
  const [orgsLoading, setOrgsLoading] = useState(true);
  const [organizationId, setOrganizationId] = useState('');
  const [roster, setRoster] = useState<OrganizationRoster | null>(null);
  const [rosterError, setRosterError] = useState<CatalogError | null>(null);
  const [rosterLoading, setRosterLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<CatalogError | null>(null);

  const latestOrgs = useRef(0);
  const latestRoster = useRef(0);
  const chosen = useRef('');

  const reloadOrgs = useCallback(() => {
    const mine = ++latestOrgs.current;
    setOrgsLoading(true);
    listAdministeredOrganizations()
      .then((list) => {
        if (mine !== latestOrgs.current) return;
        setOrgs(list);
        setOrgsError(null);
      })
      .catch((err) => {
        if (mine !== latestOrgs.current) return;
        setOrgsError(asCatalogError(err));
      })
      .finally(() => {
        if (mine === latestOrgs.current) setOrgsLoading(false);
      });
  }, []);

  const loadRoster = useCallback((id: string): Promise<void> => {
    const mine = ++latestRoster.current;
    setRosterLoading(true);
    return listOrganizationMembers(id)
      .then((found) => {
        if (mine !== latestRoster.current) return;
        setRoster(found);
        setRosterError(null);
      })
      .catch((err) => {
        if (mine !== latestRoster.current) return;
        setRoster(null);
        setRosterError(asCatalogError(err));
      })
      .finally(() => {
        if (mine === latestRoster.current) setRosterLoading(false);
      });
  }, []);

  useEffect(() => {
    reloadOrgs();
    return () => {
      latestOrgs.current += 1;
      latestRoster.current += 1;
    };
  }, [reloadOrgs]);

  const selectOrganization = useCallback(
    (id: string) => {
      chosen.current = id;
      setOrganizationId(id);
      setRoster(null);
      setRosterError(null);
      setActionError(null);
      if (id) void loadRoster(id);
      else {
        latestRoster.current += 1;
        setRosterLoading(false);
      }
    },
    [loadRoster],
  );

  const reloadRoster = useCallback(() => {
    if (chosen.current) void loadRoster(chosen.current);
  }, [loadRoster]);

  const perform = useCallback(
    async <T>(
      change: () => Promise<T>,
      options: { reload?: boolean } = {},
    ): Promise<{ ok: true; value: T } | { ok: false }> => {
      const orgId = chosen.current;
      setBusy(true);
      setActionError(null);
      try {
        const value = await change();
        if (options.reload !== false && orgId && chosen.current === orgId) await loadRoster(orgId);
        return { ok: true, value };
      } catch (err) {
        // A late failure must not show against an organisation chosen since.
        if (chosen.current === orgId) setActionError(asCatalogError(err));
        return { ok: false };
      } finally {
        setBusy(false);
      }
    },
    [loadRoster],
  );

  const clearActionError = useCallback(() => setActionError(null), []);

  return {
    orgs,
    orgsError,
    orgsLoading,
    reloadOrgs,
    organizationId,
    selectOrganization,
    roster,
    rosterError,
    rosterLoading,
    reloadRoster,
    busy,
    actionError,
    clearActionError,
    perform,
  };
}
