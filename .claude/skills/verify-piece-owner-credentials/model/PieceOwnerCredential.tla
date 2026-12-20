------------------------- MODULE PieceOwnerCredential -------------------------
(***************************************************************************)
(* One piece owner credential (one adapter.secret row, scope piece_owner)  *)
(* and the flow runs of other people that bind it.                         *)
(*                                                                         *)
(* Every action below is one Hasura call in the code, or one step that    *)
(* reads no shared state between two calls. The adapter holds no lock and *)
(* no transaction across these calls, so TLC may interleave them freely.   *)
(* The purge and the plain delete are each one call: an SQL function that  *)
(* locks adapter.workflow_run first, so a run insert cannot split it.      *)
(*                                                                         *)
(* Code paths (svo-adapter-service/app):                                   *)
(*   Resolve      main.py _resolve_flow_secrets -> piece_secrets.resolve   *)
(*                -> find_row -> FernetSecretStore.find (secrets.py)       *)
(*   InsertRun    main.py INSERT_RUN in the submit (status submitting),    *)
(*                and in _start_second_segment for a resume               *)
(*   Recheck      right after each INSERT_RUN:                             *)
(*                piece_secrets.check_still_readable ->                    *)
(*                FernetSecretStore.readable (SECRET_VERSION_KEPT)         *)
(*   FetchLive,   main.py GET /runs/{run_id}/steps/{step}/secrets ->       *)
(*   FetchOld     FernetSecretStore.get: GET_SECRET, then                  *)
(*                GET_SECRET_VERSION when the bound version is not live    *)
(*   EndRun       poller / reconcile_open_runs closes the run              *)
(*   ReplFind,    main.py PUT /piece-secrets/... -> FernetSecretStore.put: *)
(*   ReplRetain,  find, then _retain (GET_SECRET + INSERT_SECRET_VERSION), *)
(*   ReplUpdate   then UPDATE_SECRET with version = found version + 1     *)
(*   PurgeList,   secrets.purge_superseded, called by the PUT route and by *)
(*   PurgeCheck   poller.sweep_superseded_secrets: one call,               *)
(*                PURGE_SUPERSEDED_SECRET_VERSIONS. The model checks and   *)
(*                deletes one version per step, more orders than the call. *)
(*   DelCheck     main.py DELETE /piece-secrets/... (revoke=false): after  *)
(*                reconcile, FernetSecretStore.delete_unbound, one call    *)
(*                (DELETE_UNBOUND_SECRET) that checks and deletes          *)
(*   RevStart,    the same route with revoke=true: no check, then          *)
(*   RevRow,      DELETE_SECRET, DELETE_SECRET_VERSIONS                    *)
(*   RevVersions                                                           *)
(*                                                                         *)
(* Variant selects the code that the model describes:                      *)
(*   "code"             the code as it is at the sync commit               *)
(*   "before_fix"       the code before the fix of F1 and F2: the purge    *)
(*                      (LIST_SECRET_VERSIONS, then per row                *)
(*                      active_runs_bound, then DELETE_SECRET_VERSION:     *)
(*                      PurgeDelete) and the delete (active_run_rows_bound,*)
(*                      then store.delete: DelRow, DelVersions) check and  *)
(*                      delete in separate calls, and there is no Recheck  *)
(*   "revoke_skips_row" a broken variant of the code: revoke leaves the    *)
(*                      live row                                           *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS Runs, MaxVersion, Variant

ASSUME Variant \in {"code", "before_fix", "revoke_skips_row"}
ASSUME MaxVersion \in Nat /\ MaxVersion >= 2

NONE == 0

\* Every variant but before_fix has the fix of F1 and F2.
Fixed == Variant # "before_fix"

VARIABLES
    live,        \* adapter.secret: the live row's version, or NONE when the row is gone
    retained,    \* adapter.secret_version: superseded versions still stored
    purgedSet,   \* ghost: versions that the purger deleted
    run,         \* the stage of each run
    bound,       \* the version each run bound in piece_secrets.resolve
    result,      \* what the step's secret fetch got
    afterRevoke, \* ghost: the fetch started after the revoke had finished
    repl,        \* the replace route: "idle" | "found" | "retained"
    replSeen,    \* the version that store.find returned to the replace
    purge,       \* the purger: "idle" | "listed" | "deleting"
    todo,        \* the versions the purger listed and has not handled
    target,      \* the version the purger chose to delete
    owner        \* the owner's delete or revoke

vars == <<live, retained, purgedSet, run, bound, result, afterRevoke,
          repl, replSeen, purge, todo, target, owner>>

RunStages == {"idle", "resolved", "checking", "active", "fetching_old",
              "fetched", "ended", "refused"}
\* adapter_workflow_run.status in {"submitting", "running"}: the runs that
\* ACTIVE_RUNS_BOUND finds. A resolved run has no row yet.
Active(r) == run[r] \in {"checking", "active", "fetching_old", "fetched"}
BoundActive(v) == \E r \in Runs : Active(r) /\ bound[r] = v
AnyBoundActive == \E r \in Runs : Active(r)

Deleting == {"deleting", "deleting_versions", "deleted"}
Revoking == {"revoking", "revoking_versions", "revoked"}
OwnerStages == {"has"} \cup Deleting \cup Revoking

Results == {"none", "ok", "purged", "deleted", "revoked", "refused"}

\* The cause of a SECRET_REMOVED answer, for the invariants. Only the owner's
\* delete or revoke removes the live row; a retained version can also be purged.
OwnerRemoved == IF owner \in Revoking THEN "revoked" ELSE "deleted"
Removed(v) == IF v \in purgedSet THEN "purged" ELSE OwnerRemoved

TypeOK ==
    /\ live \in 0..MaxVersion
    /\ retained \subseteq 1..MaxVersion
    /\ purgedSet \subseteq 1..MaxVersion
    /\ run \in [Runs -> RunStages]
    /\ bound \in [Runs -> 0..MaxVersion]
    /\ result \in [Runs -> Results]
    /\ afterRevoke \in [Runs -> BOOLEAN]
    /\ repl \in {"idle", "found", "retained"}
    /\ replSeen \in 0..MaxVersion
    /\ purge \in {"idle", "listed", "deleting"}
    /\ todo \subseteq 1..MaxVersion
    /\ target \in 0..MaxVersion
    /\ owner \in OwnerStages

Init ==
    /\ live = 1
    /\ retained = {}
    /\ purgedSet = {}
    /\ run = [r \in Runs |-> "idle"]
    /\ bound = [r \in Runs |-> NONE]
    /\ result = [r \in Runs |-> "none"]
    /\ afterRevoke = [r \in Runs |-> FALSE]
    /\ repl = "idle"
    /\ replSeen = NONE
    /\ purge = "idle"
    /\ todo = {}
    /\ target = NONE
    /\ owner = "has"

----------------------------------------------------------------------------
(* A run of another person: submit, fetch, end.                            *)

\* piece_secrets.resolve reads the live row through store.find and binds its
\* version. A missing row refuses the submit (PIECE_OWNER_CREDENTIAL_MISSING).
\* The plan's recorded version is not modeled: it only adds refusals.
Resolve(r) ==
    /\ run[r] = "idle"
    /\ IF live # NONE
         THEN /\ run' = [run EXCEPT ![r] = "resolved"]
              /\ bound' = [bound EXCEPT ![r] = live]
              /\ UNCHANGED result
         ELSE /\ run' = [run EXCEPT ![r] = "refused"]
              /\ result' = [result EXCEPT ![r] = "refused"]
              /\ UNCHANGED bound
    /\ UNCHANGED <<live, retained, purgedSet, afterRevoke, repl, replSeen,
                   purge, todo, target, owner>>

\* INSERT_RUN writes the run row with bound_secrets and status submitting.
\* Many awaits run between Resolve and this step (userinfo, plan build).
InsertRun(r) ==
    /\ run[r] = "resolved"
    /\ run' = [run EXCEPT ![r] = IF Fixed THEN "checking" ELSE "active"]
    /\ UNCHANGED <<live, retained, purgedSet, bound, result, afterRevoke,
                   repl, replSeen, purge, todo, target, owner>>

\* Not in before_fix: after the row exists, read the bound version again. A
\* version that is gone fails the run before Tapis gets it.
Recheck(r) ==
    /\ run[r] = "checking"
    /\ IF live = bound[r] \/ bound[r] \in retained
         THEN /\ run' = [run EXCEPT ![r] = "active"]
              /\ UNCHANGED result
         ELSE /\ run' = [run EXCEPT ![r] = "refused"]
              /\ result' = [result EXCEPT ![r] = "refused"]
    /\ UNCHANGED <<live, retained, purgedSet, bound, afterRevoke,
                   repl, replSeen, purge, todo, target, owner>>

\* FernetSecretStore.get, first call: GET_SECRET. No row: SECRET_REMOVED.
\* The live version is the bound one: open_ the row just read.
FetchLive(r) ==
    /\ run[r] = "active"
    /\ afterRevoke' = [afterRevoke EXCEPT ![r] = (owner = "revoked")]
    /\ IF live = NONE
         THEN /\ run' = [run EXCEPT ![r] = "fetched"]
              /\ result' = [result EXCEPT ![r] = OwnerRemoved]
         ELSE IF live = bound[r]
           THEN /\ run' = [run EXCEPT ![r] = "fetched"]
                /\ result' = [result EXCEPT ![r] = "ok"]
           ELSE /\ run' = [run EXCEPT ![r] = "fetching_old"]
                /\ UNCHANGED result
    /\ UNCHANGED <<live, retained, purgedSet, bound, repl, replSeen,
                   purge, todo, target, owner>>

\* FernetSecretStore.get, second call: GET_SECRET_VERSION for the bound version.
FetchOld(r) ==
    /\ run[r] = "fetching_old"
    /\ run' = [run EXCEPT ![r] = "fetched"]
    /\ result' = [result EXCEPT ![r] =
                    IF bound[r] \in retained THEN "ok" ELSE Removed(bound[r])]
    /\ UNCHANGED <<live, retained, purgedSet, bound, afterRevoke,
                   repl, replSeen, purge, todo, target, owner>>

\* The poller or a reconcile closes the run (status leaves submitting/running).
EndRun(r) ==
    /\ run[r] \in {"active", "fetched"}
    /\ run' = [run EXCEPT ![r] = "ended"]
    /\ UNCHANGED <<live, retained, purgedSet, bound, result, afterRevoke,
                   repl, replSeen, purge, todo, target, owner>>

----------------------------------------------------------------------------
(* The owner replaces the credential. The guard on the owner's own runs   *)
(* (_refuse_while_own_run) is left out: the runs here are other people's. *)

ReplFind ==
    /\ repl = "idle" /\ owner = "has"
    /\ live # NONE /\ live < MaxVersion
    /\ repl' = "found"
    /\ replSeen' = live
    /\ UNCHANGED <<live, retained, purgedSet, run, bound, result, afterRevoke,
                   purge, todo, target, owner>>

\* _retain reads the row again and stores its current version as superseded.
ReplRetain ==
    /\ repl = "found"
    /\ IF live = NONE
         THEN /\ repl' = "idle" /\ UNCHANGED retained
         ELSE /\ repl' = "retained" /\ retained' = retained \cup {live}
    /\ UNCHANGED <<live, purgedSet, run, bound, result, afterRevoke, replSeen,
                   purge, todo, target, owner>>

\* UPDATE_SECRET by primary key. A row deleted meanwhile updates nothing.
ReplUpdate ==
    /\ repl = "retained"
    /\ repl' = "idle"
    /\ live' = IF live = NONE THEN NONE ELSE replSeen + 1
    /\ UNCHANGED <<retained, purgedSet, run, bound, result, afterRevoke, replSeen,
                   purge, todo, target, owner>>

----------------------------------------------------------------------------
(* purge_superseded. The PUT route and the poller sweep both call it; one  *)
(* purger with free timing covers both callers.                           *)

PurgeList ==
    /\ purge = "idle" /\ retained # {}
    /\ purge' = "listed"
    /\ todo' = retained
    /\ UNCHANGED <<live, retained, purgedSet, run, bound, result, afterRevoke,
                   repl, replSeen, target, owner>>

\* active_runs_bound for one listed row. A bound active run keeps it.
PurgeCheck ==
    /\ purge = "listed"
    /\ IF todo = {}
         THEN /\ purge' = "idle"
              /\ UNCHANGED <<todo, target, retained, purgedSet>>
         ELSE \E v \in todo :
              /\ todo' = todo \ {v}
              \* The fix also keeps a version that is still live: between _retain
              \* and UPDATE_SECRET the retained copy is not superseded yet.
              /\ IF BoundActive(v) \/ (Fixed /\ v = live)
                   THEN UNCHANGED <<purge, target, retained, purgedSet>>
                   ELSE IF Fixed
                     THEN /\ retained' = retained \ {v}
                          /\ purgedSet' = purgedSet \cup ({v} \cap retained)
                          /\ UNCHANGED <<purge, target>>
                     ELSE /\ purge' = "deleting" /\ target' = v
                          /\ UNCHANGED <<retained, purgedSet>>
    /\ UNCHANGED <<live, run, bound, result, afterRevoke, repl, replSeen, owner>>

PurgeDelete ==
    /\ purge = "deleting"
    /\ purge' = "listed"
    /\ retained' = retained \ {target}
    /\ purgedSet' = purgedSet \cup ({target} \cap retained)
    /\ target' = NONE
    /\ UNCHANGED <<live, run, bound, result, afterRevoke, repl, replSeen,
                   todo, owner>>

----------------------------------------------------------------------------
(* The owner deletes (refused while any active run is bound) or revokes.   *)
(* A refused delete changes nothing, so it is not an action here.         *)

DelCheck ==
    /\ owner = "has" /\ live # NONE
    /\ ~AnyBoundActive
    /\ IF Fixed
         THEN /\ owner' = "deleted" /\ live' = NONE /\ retained' = {}
         ELSE /\ owner' = "deleting" /\ UNCHANGED <<live, retained>>
    /\ UNCHANGED <<purgedSet, run, bound, result, afterRevoke, repl, replSeen,
                   purge, todo, target>>

DelRow ==
    /\ owner = "deleting"
    /\ owner' = "deleting_versions"
    /\ live' = NONE
    /\ UNCHANGED <<retained, purgedSet, run, bound, result, afterRevoke,
                   repl, replSeen, purge, todo, target>>

DelVersions ==
    /\ owner = "deleting_versions"
    /\ owner' = "deleted"
    /\ retained' = {}
    /\ UNCHANGED <<live, purgedSet, run, bound, result, afterRevoke,
                   repl, replSeen, purge, todo, target>>

RevStart ==
    /\ owner = "has" /\ live # NONE
    /\ owner' = "revoking"
    /\ UNCHANGED <<live, retained, purgedSet, run, bound, result, afterRevoke,
                   repl, replSeen, purge, todo, target>>

RevRow ==
    /\ owner = "revoking"
    /\ owner' = "revoking_versions"
    /\ live' = IF Variant = "revoke_skips_row" THEN live ELSE NONE
    /\ UNCHANGED <<retained, purgedSet, run, bound, result, afterRevoke,
                   repl, replSeen, purge, todo, target>>

RevVersions ==
    /\ owner = "revoking_versions"
    /\ owner' = "revoked"
    /\ retained' = {}
    /\ UNCHANGED <<live, purgedSet, run, bound, result, afterRevoke,
                   repl, replSeen, purge, todo, target>>

\* Nothing is left to do: every run ended or was refused, no route is midway.
Done ==
    /\ \A r \in Runs : run[r] \in {"ended", "refused"}
    /\ repl = "idle" /\ purge = "idle"
    /\ owner \in {"has", "deleted", "revoked"}
    /\ UNCHANGED vars

Next ==
    \/ \E r \in Runs : Resolve(r) \/ InsertRun(r) \/ Recheck(r)
                       \/ FetchLive(r) \/ FetchOld(r) \/ EndRun(r)
    \/ ReplFind \/ ReplRetain \/ ReplUpdate
    \/ PurgeList \/ PurgeCheck \/ PurgeDelete
    \/ DelCheck \/ DelRow \/ DelVersions
    \/ RevStart \/ RevRow \/ RevVersions
    \/ Done

Spec == Init /\ [][Next]_vars

----------------------------------------------------------------------------
(* The promises (design D6, docs/design/2026-12-08-owner-credentials-...)  *)

\* A replacement never takes away the version that another person's run bound:
\* the purge never deletes it while that run can still fetch it.
ReplaceKeepsBoundVersion == \A r \in Runs : result[r] # "purged"

\* A plain delete never cuts off a run: it is refused while any run is bound.
DeleteWaitsForRuns == \A r \in Runs : result[r] # "deleted"

\* After a revoke has finished, no fetch gets the value.
RevokeCutsOff == \A r \in Runs : ~(result[r] = "ok" /\ afterRevoke[r])

=============================================================================
