# Runbook: run access (the Tapis Workflows run group)

Who may run workflows in DYNAMO, how a run admin grants it, and where a refusal is traced.
Design: `docs/design/2026-12-08-admin-access-page.md`.

## The rules

- Every run is submitted to Tapis Workflows under one group, the adapter's
  `tapis_workflow_group` setting. A user who is not a member of that group cannot run.
- Tapis decides every change. Any run admin may add or remove members and add someone as a run
  admin. Only the group's owner may remove a run admin, and the owner cannot be removed.
- DYNAMO's own rules sit on top, as guard rails, not access controls: the page never removes or
  demotes an admin, never removes the owner or the person using it, and "Make run admin" works
  only for CKAN sysadmins (the Ensemble Manager checks CKAN).
- Catalog access (CKAN organisation roles) is a separate control on the same page. Granting one
  does not grant the other.

## Grant or remove run access

Open **Access** in the sidebar (`/admin/access`). The link shows for CKAN organisation admins,
CKAN sysadmins and run admins. The Run access section shows to run admins.

- **Add a member:** type their TACC username, confirm. A name with no Tapis account is refused
  ("No Tapis account with that username").
- **Remove a member:** press Remove on their row, confirm.
- **Make a run admin:** press "Make … a run admin" on a CKAN sysadmin, in the member list or the
  Candidates list, and confirm.
  - For someone not yet in the group, this adds them as a run admin.
  - For a member, the Ensemble Manager removes them and adds them back as a run admin, because
    Tapis cannot change a member's role in place today. If adding them back as an admin fails,
    they are added back as a member and the page says so. If that fails too, the page says they
    may no longer be in the group: check the list and add them again if needed.

## What a user without access sees

- Before a run, the run checks say "You cannot run workflows yet" and that they are not in the
  run group, with whom to ask and the support contact.
- If they send a run anyway, it is refused with the same message, and the run is marked failed.

## Tracing

- **A refused run:** the run's provenance has a `workflow_submit_failed` event with code
  `RUN_GROUP_NOT_MEMBER` (Tapis said they are not in the group) or `RUN_GROUP_NO_ACCESS` (Tapis
  refused for another reason, such as an account that cannot use Tapis Workflows). The adapter
  also logs a `run_group_refused` line, and each refused run check a `run_group_check` line.
- **An access change:** each change, step and refusal is a row in the `run_group_change` table
  (who, what, whom, result, the state read back afterwards, time). Read it in the Hasura
  console; no DYNAMO page shows it. The Ensemble Manager also logs a `run_group_change` line,
  but pod logs are lost when a pod restarts.
- The table says what was done through DYNAMO. The Tapis group itself is the truth about who is
  in it.
