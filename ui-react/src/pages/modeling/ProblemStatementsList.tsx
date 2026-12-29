import { useEffect, useMemo, useState } from 'react';
import { useQuery } from '@apollo/client';
import { useNavigate } from 'react-router-dom';
import { Pencil, Trash2, Plus, Search, X, ClipboardList, MapPin, Share2 } from 'lucide-react';

import { LIST_TOP_REGIONS } from '@/graphql/queries/regions';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { useToast } from '@/components/ui/use-toast';

import { useAuth } from '@/lib/auth/useAuth';
import { EmptyState } from '@/components/common/EmptyState';

import {
  useListProblemStatementsQuery,
  useInsertProblemStatementMutation,
  useUpdateProblemStatementMutation,
  useDeleteProblemStatementMutation,
  useInsertProblemStatementProvenanceMutation,
  useInsertTaskMutation,
  useInsertTaskProvenanceMutation,
  useInsertThreadMutation,
  useInsertThreadProvenanceMutation,
  getLatestEvent,
  getLatestEventOfType,
  generateModelingId,
  type ProblemStatement,
} from '@/graphql/generated/modeling';
import { provisionTask } from '@/lib/modeling/provisionTask';
import { modelingAccess } from '@/lib/modeling/access';
import { ShareProblemStatementDialog } from '@/components/modeling/ShareProblemStatementDialog';
import { SharedWithYouBadge } from '@/components/modeling/SharedWithYouBadge';
import { assertDeleted } from '@/lib/modeling/assertDeleted';
import { formatDateTime } from '@/lib/datetime';

// ─── Types ────────────────────────────────────────────────────────────────────

interface FormValues {
  id: string;
  name: string;
  regionId: string;
  startDate: string;
  endDate: string;
  notes: string;
}

const EMPTY_FORM: FormValues = {
  id: '',
  name: '',
  regionId: '',
  startDate: '2000-01-01',
  endDate: new Date().toISOString().split('T')[0] ?? '',
  notes: '',
};

// ─── Helpers ──────────────────────────────────────────────────────────────────

function formatDate(iso?: string | null): string {
  if (!iso) return '';
  return iso.split('T')[0] ?? '';
}

// ─── Region types ─────────────────────────────────────────────────────────────

interface TopRegion {
  id: string;
  name: string;
}

interface ListTopRegionsData {
  region: TopRegion[];
}

// ─── Component ───────────────────────────────────────────────────────────────

interface ProblemStatementsListProps {
  /** Optional initial region ID; when omitted, all problem statements are shown. */
  regionId?: string;
}

/**
 * ProblemStatementsList — lists all problem statements, optionally scoped to a region.
 * Supports create, edit, delete, and free-text search. Permission-gated
 * edit/delete icons match the legacy LitElement component exactly.
 */
export function ProblemStatementsList({ regionId }: ProblemStatementsListProps) {
  const navigate = useNavigate();
  const { user, isAuthenticated, isLoading: authLoading } = useAuth();
  const { toast } = useToast();

  // ── regions ─────────────────────────────────────────────────────────────────
  // problem_statement.region_id is a FK to the region table. The list is
  // unfiltered until the user chooses a region; creation still requires a real
  // region selected in the dialog.
  const { data: regionsData } = useQuery<ListTopRegionsData>(LIST_TOP_REGIONS);
  const regions = useMemo(() => regionsData?.region ?? [], [regionsData]);

  const [selectedRegionId, setSelectedRegionId] = useState<string | undefined>(
    regionId && regionId !== 'DEFAULT' ? regionId : undefined,
  );
  const selectedRegionName = regions.find((r) => r.id === selectedRegionId)?.name ?? '';

  useEffect(() => {
    if (regionId && regionId !== 'DEFAULT' && regions.some((r) => r.id === regionId)) {
      setSelectedRegionId(regionId);
    }
  }, [regions, regionId]);

  // ── data ──────────────────────────────────────────────────────────────────
  const { data, loading, error, refetch } = useListProblemStatementsQuery({
    variables: {
      where: selectedRegionId ? { region_id: { _eq: selectedRegionId } } : {},
    },
    // The query includes the private permissions relationship. Do not let it
    // run as anonymous while AuthProvider is restoring the bearer token.
    skip: authLoading || !isAuthenticated,
    fetchPolicy: 'cache-and-network',
  });

  // ── mutations ─────────────────────────────────────────────────────────────
  const [insertPS] = useInsertProblemStatementMutation();
  const [updatePS] = useUpdateProblemStatementMutation();
  const [deletePS] = useDeleteProblemStatementMutation();
  const [insertProvenance] = useInsertProblemStatementProvenanceMutation();
  const [insertTask] = useInsertTaskMutation();
  const [insertTaskProvenance] = useInsertTaskProvenanceMutation();
  const [insertThread] = useInsertThreadMutation();
  const [insertThreadProvenance] = useInsertThreadProvenanceMutation();

  // ── local state ───────────────────────────────────────────────────────────
  const [filter, setFilter] = useState('');
  const [dialogOpen, setDialogOpen] = useState(false);
  const [form, setForm] = useState<FormValues>(EMPTY_FORM);
  const [saving, setSaving] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<ProblemStatement | null>(null);
  const [shareTargetId, setShareTargetId] = useState<string | null>(null);

  // ── derived ───────────────────────────────────────────────────────────────
  const statements = useMemo(() => {
    const provenance = data?.problem_statement_provenance ?? [];
    const eventsByStatement = new Map<string, typeof provenance>();
    for (const event of provenance) {
      if (!event.problem_statement_id) continue;
      const events = eventsByStatement.get(event.problem_statement_id) ?? [];
      events.push(event);
      eventsByStatement.set(event.problem_statement_id, events);
    }
    return (data?.problem_statement ?? []).map((ps) => ({
      ...ps,
      // Older deployed Hasura metadata does not expose the reverse `events`
      // relationship. Use the direct provenance query there, while retaining
      // mocked/compatible responses that still include the relationship.
      events: eventsByStatement.get(ps.id) ?? ps.events ?? [],
    }));
  }, [data]);

  // Looked up by id so the open dialog follows the refetched grants.
  const shareTarget = statements.find((ps) => ps.id === shareTargetId) ?? null;

  const filtered = statements
    .filter((ps) => !filter || (ps.name ?? '').toLowerCase().includes(filter.toLowerCase()))
    .sort((a, b) => {
      const ta = getLatestEvent(a.events)?.timestamp ?? '';
      const tb = getLatestEvent(b.events)?.timestamp ?? '';
      return ta < tb ? 1 : -1;
    });

  // ── form helpers ──────────────────────────────────────────────────────────
  function openAddDialog() {
    setForm({ ...EMPTY_FORM, regionId: selectedRegionId ?? '' });
    setDialogOpen(true);
  }

  function openEditDialog(ps: ProblemStatement) {
    const lastNotes = getLatestEventOfType(['CREATE', 'UPDATE'], ps.events)?.notes ?? '';
    setForm({
      id: ps.id,
      name: ps.name ?? '',
      regionId: ps.region_id,
      startDate: formatDate(ps.start_date),
      endDate: formatDate(ps.end_date),
      notes: lastNotes,
    });
    setDialogOpen(true);
  }

  function closeDialog() {
    setDialogOpen(false);
    setForm(EMPTY_FORM);
  }

  // ── submit ────────────────────────────────────────────────────────────────
  async function handleSubmit() {
    if (!form.name.trim()) {
      toast({ title: 'Name is required', variant: 'destructive' });
      return;
    }
    if (!form.startDate || !form.endDate) {
      toast({ title: 'Both dates are required', variant: 'destructive' });
      return;
    }
    if (form.startDate >= form.endDate) {
      toast({
        title: 'Start date must be before end date',
        variant: 'destructive',
      });
      return;
    }
    if (!form.regionId) {
      toast({ title: 'A region is required', variant: 'destructive' });
      return;
    }

    setSaving(true);
    try {
      const isEdit = !!form.id;
      if (isEdit) {
        await updatePS({
          variables: {
            id: form.id,
            name: form.name.trim(),
            regionId: form.regionId,
            startDate: form.startDate,
            endDate: form.endDate,
          },
        });
        if (user?.username) {
          await insertProvenance({
            variables: {
              problemStatementId: form.id,
              event: 'UPDATE',
              userid: user.username,
              notes: form.notes || null,
            },
          });
        }
        toast({ title: 'Problem statement updated' });
      } else {
        const newId = generateModelingId('problem_statement');
        await insertPS({
          variables: {
            id: newId,
            name: form.name.trim(),
            regionId: form.regionId,
            startDate: form.startDate,
            endDate: form.endDate,
          },
        });
        if (user?.username) {
          await insertProvenance({
            variables: {
              problemStatementId: newId,
              event: 'CREATE',
              userid: user.username,
              notes: form.notes || null,
            },
          });
        }
        // Silently bootstrap a first task + default thread so the user lands on
        // a populated detail page instead of an empty "Add new task" prompt.
        // The task name is seeded from the problem-statement name (editable).
        await provisionTask(
          { insertTask, insertTaskProvenance, insertThread, insertThreadProvenance },
          {
            problemStatementId: newId,
            taskName: form.name.trim(),
            startDate: form.startDate,
            endDate: form.endDate,
            regionId: form.regionId || null,
            userId: user?.username,
          },
        );
        toast({ title: 'Problem statement created' });
        navigate(`/modeling/problem-statement/${newId}`);
      }
      closeDialog();
      await refetch();
    } catch (err) {
      console.error(err);
      toast({ title: 'Save failed', description: String(err), variant: 'destructive' });
    } finally {
      setSaving(false);
    }
  }

  // ── delete ────────────────────────────────────────────────────────────────
  async function handleDelete() {
    if (!deleteTarget) return;
    try {
      const { data: deleted } = await deletePS({ variables: { id: deleteTarget.id } });
      assertDeleted(deleted?.delete_problem_statement_by_pk, 'Problem statement');
      toast({ title: 'Problem statement deleted' });
      await refetch();
    } catch (err) {
      console.error(err);
      toast({
        title: 'Delete failed',
        description: String(err),
        variant: 'destructive',
      });
    } finally {
      setDeleteTarget(null);
    }
  }

  // ── render ────────────────────────────────────────────────────────────────

  return (
    <div className="flex flex-col gap-6">
      {/* ── Header ──────────────────────────────────────────────────────── */}
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Problem Statements</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Problem statements belong to a region. Choose a region, then pick a problem from the list
          or click Add to create a new one.
        </p>
      </div>

      {/* ── Region scope + search + Add button ───────────────────────────── */}
      {/* The region is the scope of the whole list, not a secondary filter.
          It goes first, it carries a visible label, and the summary line
          below repeats the region name so the scope is never a guess. */}
      <div className="flex flex-col gap-3 rounded-lg border bg-muted/40 p-3 lg:flex-row lg:items-end">
        <div className="flex flex-col gap-1.5 lg:w-[260px]">
          <Label
            htmlFor="ps-region-filter"
            className="flex h-4 items-center gap-1.5 text-xs leading-none"
          >
            <MapPin className="h-3.5 w-3.5 text-emerald-700" aria-hidden />
            Region
          </Label>
          <Select
            value={selectedRegionId ?? ''}
            onValueChange={(v) => setSelectedRegionId(v)}
            disabled={regions.length === 0}
          >
            <SelectTrigger
              id="ps-region-filter"
              className="bg-background font-medium"
              aria-label="Filter by region"
            >
              <SelectValue placeholder="Select a region…" />
            </SelectTrigger>
            <SelectContent>
              {regions.map((r) => (
                <SelectItem key={r.id} value={r.id}>
                  {r.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>

        <div className="flex flex-1 flex-col gap-1.5">
          <Label htmlFor="ps-search" className="flex h-4 items-center text-xs leading-none">
            Search
          </Label>
          <div className="relative">
            <Search className="absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" />
            <Input
              id="ps-search"
              placeholder="Search problem statements…"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              className="bg-background pl-9 pr-9"
              aria-label="Search problem statements"
            />
            {filter && (
              <button
                type="button"
                onClick={() => setFilter('')}
                className="absolute right-2.5 top-2.5 text-muted-foreground hover:text-foreground"
                aria-label="Clear search"
              >
                <X className="h-4 w-4" />
              </button>
            )}
          </div>
        </div>

        <Button onClick={openAddDialog} aria-label="Add problem statement">
          <Plus className="mr-1.5 h-4 w-4" />
          Add
        </Button>
      </div>

      {/* ── Scope summary ─────────────────────────────────────────────────── */}
      {!loading && !error && (
        <p className="-mt-3 text-sm text-muted-foreground" aria-live="polite">
          {filtered.length} problem {filtered.length === 1 ? 'statement' : 'statements'} in{' '}
          {selectedRegionName ? (
            <span className="font-medium text-foreground">{selectedRegionName}</span>
          ) : (
            <span className="font-medium text-foreground">all regions</span>
          )}
          {filter && <> that match “{filter}”</>}
        </p>
      )}

      {/* ── Error ────────────────────────────────────────────────────────── */}
      {error && !data && !authLoading && isAuthenticated && (
        <p className="text-sm text-destructive" role="alert">
          Failed to load problem statements: {error.message}
        </p>
      )}

      {/* ── Loading skeletons ─────────────────────────────────────────────── */}
      {loading && !data && (
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
          {Array.from({ length: 4 }).map((_, i) => (
            <Skeleton key={i} className="h-36 w-full rounded-lg" />
          ))}
        </div>
      )}

      {/* ── Empty state ───────────────────────────────────────────────────── */}
      {!loading && filtered.length === 0 && (
        <EmptyState
          icon={<ClipboardList className="h-10 w-10 opacity-40" />}
          title={
            filter
              ? 'No matches'
              : selectedRegionName
                ? `No problem statements in ${selectedRegionName}`
                : 'No problem statements'
          }
          description={
            filter
              ? `No problem statement in ${selectedRegionName || 'all regions'} matches your search. Clear the search or choose another region.`
              : selectedRegionName
                ? 'Choose another region, or click Add to create the first problem statement here.'
                : 'Click Add to create the first problem statement.'
          }
        />
      )}

      {/* ── Grid of cards ─────────────────────────────────────────────────── */}
      {filtered.length > 0 && (
        <div
          className="grid grid-cols-1 gap-4 md:grid-cols-2"
          role="list"
          aria-label="Problem statements"
        >
          {filtered.map((ps) => (
            <ProblemStatementCard
              key={ps.id}
              ps={ps}
              currentUserId={user?.username ?? null}
              onSelect={() => navigate(`/modeling/problem-statement/${ps.id}`)}
              onEdit={() => openEditDialog(ps)}
              onDelete={() => setDeleteTarget(ps)}
              onShare={() => setShareTargetId(ps.id)}
            />
          ))}
        </div>
      )}

      {/* ── Add / Edit dialog ─────────────────────────────────────────────── */}
      <ProblemStatementDialog
        open={dialogOpen}
        isEdit={!!form.id}
        form={form}
        regions={regions}
        saving={saving}
        onChange={(field, val) => setForm((f) => ({ ...f, [field]: val }))}
        onSubmit={handleSubmit}
        onCancel={closeDialog}
      />

      {/* ── Share dialog ──────────────────────────────────────────────────── */}
      {shareTarget && (
        <ShareProblemStatementDialog
          open
          onOpenChange={(open) => !open && setShareTargetId(null)}
          problemStatementId={shareTarget.id}
          problemStatementName={shareTarget.name}
          owner={shareTarget.owner_username}
          grants={shareTarget.permissions}
          onChanged={refetch}
        />
      )}

      {/* ── Delete confirmation ───────────────────────────────────────────── */}
      <AlertDialog open={!!deleteTarget} onOpenChange={(open) => !open && setDeleteTarget(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete problem statement?</AlertDialogTitle>
            <AlertDialogDescription>
              This will permanently delete &quot;{deleteTarget?.name}&quot; and all associated tasks
              and sub-tasks. This action cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={handleDelete}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

// ─── Card sub-component ───────────────────────────────────────────────────────

interface CardProps {
  ps: ProblemStatement;
  currentUserId: string | null;
  onSelect: () => void;
  onEdit: () => void;
  onDelete: () => void;
  onShare: () => void;
}

function ProblemStatementCard({
  ps,
  currentUserId,
  onSelect,
  onEdit,
  onDelete,
  onShare,
}: CardProps) {
  const access = modelingAccess(
    { problem_statement: { owner: ps.owner_username, grants: ps.permissions } },
    currentUserId,
  ).problem_statement;
  const createEvent = getLatestEventOfType(['CREATE'], ps.events);
  const lastEvent = getLatestEvent(ps.events);

  // Size/progress signal from the nested tasks/threads (visible to this user).
  const taskCount = ps.tasks?.length ?? 0;
  const allThreads = (ps.tasks ?? []).flatMap((t) => t.threads ?? []);
  const subtaskCount = allThreads.length;
  const withModel = allThreads.filter((t) => (t.thread_models?.length ?? 0) > 0).length;

  return (
    <div
      role="listitem"
      className="group flex cursor-pointer gap-4 rounded-lg border bg-card p-4 shadow-sm transition-shadow hover:shadow-md"
      onClick={onSelect}
      onKeyDown={(e) => e.key === 'Enter' && onSelect()}
      tabIndex={0}
      aria-label={ps.name ?? 'Unnamed problem statement'}
    >
      {/* Icon */}
      <div className="flex items-center text-emerald-700">
        <ClipboardList className="h-12 w-12 opacity-80" />
      </div>

      {/* Content */}
      <div className="min-w-0 flex-1">
        {/* Title row */}
        <div className="flex items-start justify-between gap-2">
          <h3 className="truncate font-semibold leading-tight">{ps.name ?? 'Unnamed'}</h3>

          {/* Action buttons — stop propagation so click doesn't open detail */}
          <div className="flex shrink-0 gap-1">
            {access.share && (
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="h-6 w-6 text-muted-foreground opacity-0 transition-opacity hover:text-foreground focus-visible:opacity-100 group-hover:opacity-100"
                aria-label={`Share ${ps.name}`}
                onClick={(e) => {
                  e.stopPropagation();
                  onShare();
                }}
              >
                <Share2 className="h-4 w-4" aria-hidden />
              </Button>
            )}
            {access.write && (
              <button
                type="button"
                aria-label={`Edit ${ps.name}`}
                onClick={(e) => {
                  e.stopPropagation();
                  onEdit();
                }}
                className="rounded p-1 text-muted-foreground opacity-0 transition-opacity hover:bg-muted hover:text-foreground group-hover:opacity-100"
              >
                <Pencil className="h-4 w-4" />
              </button>
            )}
            {access.delete && (
              <button
                type="button"
                aria-label={`Delete ${ps.name}`}
                onClick={(e) => {
                  e.stopPropagation();
                  onDelete();
                }}
                className="rounded p-1 text-muted-foreground opacity-0 transition-opacity hover:bg-muted hover:text-destructive group-hover:opacity-100"
              >
                <Trash2 className="h-4 w-4" />
              </button>
            )}
          </div>
        </div>

        <hr className="my-2" />

        {/* Metadata */}
        <div className="space-y-1 text-sm text-muted-foreground">
          <p className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-xs">
            <span className="font-medium text-foreground">{taskCount}</span> tasks
            <span aria-hidden>·</span>
            <span className="font-medium text-foreground">{subtaskCount}</span> sub-tasks
            {subtaskCount > 0 && (
              <>
                <span aria-hidden>·</span>
                <span className="font-medium text-emerald-700">{withModel}</span> with a model
              </>
            )}
          </p>
          <p className="flex flex-wrap items-center gap-2 text-xs">
            <span>
              <span className="font-medium">Owner:</span> {ps.owner_username ?? 'No owner'}
            </span>
            {!access.share && access.read && <SharedWithYouBadge canWrite={access.write} />}
          </p>
          <p>
            <span className="font-medium">Time period:</span> {formatDate(ps.start_date)} to{' '}
            {formatDate(ps.end_date)}
          </p>
          {createEvent && (
            <p className="text-xs">
              Created by {createEvent.userid} at {formatDateTime(createEvent.timestamp, '')}
            </p>
          )}
          {lastEvent && (
            <p className="text-xs">
              Last updated by {lastEvent.userid} at {formatDateTime(lastEvent.timestamp, '')}
            </p>
          )}
        </div>
      </div>
    </div>
  );
}

// ─── Dialog sub-component ─────────────────────────────────────────────────────

interface DialogProps {
  open: boolean;
  isEdit: boolean;
  form: FormValues;
  regions: TopRegion[];
  saving: boolean;
  onChange: (field: keyof FormValues, value: string) => void;
  onSubmit: () => void;
  onCancel: () => void;
}

function ProblemStatementDialog({
  open,
  isEdit,
  form,
  regions,
  saving,
  onChange,
  onSubmit,
  onCancel,
}: DialogProps) {
  return (
    <Dialog open={open} onOpenChange={(v) => !v && onCancel()}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>
            {isEdit ? 'Edit problem statement' : 'What is your problem statement?'}
          </DialogTitle>
        </DialogHeader>

        {!isEdit && (
          <p className="text-sm text-muted-foreground">
            Please enter a short text to describe the overall problem. For example, &quot;Explore
            interventions to increase agricultural productivity in South Sudan&quot;.
          </p>
        )}

        <div className="grid gap-4 py-2">
          {/* Name */}
          <div className="grid gap-1.5">
            <Label htmlFor="ps-name">Problem statement name</Label>
            <Input
              id="ps-name"
              value={form.name}
              onChange={(e) => onChange('name', e.target.value)}
              placeholder="e.g. Explore interventions to increase crop yield"
              required
            />
          </div>

          {/* Region */}
          <div className="grid gap-1.5">
            <Label htmlFor="ps-region">Region</Label>
            <Select
              value={form.regionId || undefined}
              onValueChange={(v) => onChange('regionId', v)}
            >
              <SelectTrigger id="ps-region" aria-label="Region">
                <SelectValue placeholder="Select a region…" />
              </SelectTrigger>
              <SelectContent>
                {regions.map((r) => (
                  <SelectItem key={r.id} value={r.id}>
                    {r.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          {/* Time period */}
          <div className="grid gap-1.5">
            <Label>Time period</Label>
            <div className="flex items-center gap-2">
              <Input
                type="date"
                id="ps-start"
                value={form.startDate}
                onChange={(e) => onChange('startDate', e.target.value)}
                aria-label="Start date"
                className="flex-1"
              />
              <span className="text-sm text-muted-foreground">to</span>
              <Input
                type="date"
                id="ps-end"
                value={form.endDate}
                onChange={(e) => onChange('endDate', e.target.value)}
                aria-label="End date"
                className="flex-1"
              />
            </div>
          </div>

          {/* Notes */}
          <div className="grid gap-1.5">
            <Label htmlFor="ps-notes">Notes</Label>
            <textarea
              id="ps-notes"
              rows={3}
              value={form.notes}
              onChange={(e) => onChange('notes', e.target.value)}
              className="flex min-h-[80px] w-full rounded-md border border-input bg-transparent px-3 py-2 text-sm shadow-sm placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
              placeholder="Optional notes…"
            />
          </div>
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={onCancel} disabled={saving}>
            Cancel
          </Button>
          <Button onClick={onSubmit} disabled={saving}>
            {saving ? 'Saving…' : isEdit ? 'Save changes' : 'Submit'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
