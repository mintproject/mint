# Give people catalog access from inside DYNAMO

## Status

**Implemented, in review** (PR #530), 2026-12-08.

- Revised after a security review and a skeptic review, which asked for small changes.
- Revised again after step 0 (the CKAN checks). The write checks ran on a local CKAN
  2.11.7 set up like the live catalog. Two live checks are still owed: a read-only probe
  with a real account, and a brand-new account's first sign-in.
- The user chose the approach: CKAN only. DYNAMO stores nothing new, and CKAN's admins
  are DYNAMO's admins for this page.
- This follows #522, in the same PR (#530): that fix tells a user with no organisation
  who to ask, and this page is where the person asked can act.

## Objective

A CKAN organisation admin can add a DYNAMO user to their organisation from inside DYNAMO,
as an editor or a member, and can see and change who is already in it. The user can then
upload datasets without anyone opening CKAN's own pages.

## User need

In the 2026-12-07 walkthrough (#522), a new user could not upload until an admin added
them to a CKAN organisation. The admin had to:

- work in CKAN's own pages;
- know that being a member of an organisation is not enough: creating datasets needs the
  editor role;
- find the user by a username they had to ask for.

## Current code/system summary

What the design rests on. "Local" means the step-0 tests on a local CKAN 2.11.7 with the
live catalog's plugins and `public_user_details = false`.

- **Uploads already talk to CKAN directly.** `ui-react/src/lib/ckan-upload.ts` calls the
  CKAN action API (`DATA_CATALOG_API`, `https://ckan.tacc.utexas.edu` on dev) from the
  browser with the user's own Tapis token as `Authorization: Bearer`.
- **CORS allows it.** Checked live: a JSON POST with `Authorization` from
  `https://mintdevui.pods.portals.tapis.io` passes the preflight. The allow-list admits
  any `*.tacc.utexas.edu` host and any `*.pods.portals.tapis.io` pod, with credentials.
  `*.github.io` and `*.netlify.app` are not admitted.
- **A first call creates the caller's CKAN account.** The `oauth2` plugin's request
  loader reads the bearer token, finds the matching CKAN user, and otherwise creates
  one (`oauth2.py`, `identify`). It creates the caller's account only. The CKAN username is the Tapis username. A live
  check with a brand-new account is still owed.
- **Sysadmins are made by hand.** The plugin can make someone a sysadmin from a token
  group claim, but the live config sets no group-membership field
  (`ckan-docker/.env.prod.config`), so it never does.
- **CKAN answers an unrecognised caller as anonymous.** An expired token gets the
  anonymous answer, not a 401. `organization_list_for_user` returns an empty list, and a
  write returns 403.
- **Roles.** Checked locally:
  - an organisation *admin* can add, change and remove any member, other admins
    included, and can make anyone an admin through the API;
  - CKAN does not protect the last admin: an admin can remove themselves and leave the
    organisation with none;
  - *editors* and *members* are refused (403) on every membership change;
  - the admin role cascades to child organisations (`roles_that_cascade_to_sub_groups`
    is CKAN's default, `admin`; the live config does not change it). An admin of a
    parent organisation manages its children's members too;
  - a CKAN *sysadmin* manages every organisation.
- **Which organisations someone administers:**
  `organization_list_for_user?permission=membership`. Not `manage_group`: in CKAN that
  permission belongs to editors and members too (it means "may add datasets to
  groups"), so it lists organisations the person cannot manage. Checked locally.
- **Member lists** (`organization_show?include_users=true`) are shown to the
  organisation's own members, editors and admins, and to sysadmins. Anyone else, and
  anonymous callers, get 403 (also checked live, anonymously). The entries hold
  `name`, `display_name`, `fullname`, `capacity`, `id`, `state` and `sysadmin`, and no
  email, even for a sysadmin.
- **Any signed-in user can look up and search accounts.** `public_user_details = false`
  (live config) only shuts out anonymous callers: `user_show` and `user_list?q=` work for
  any signed-in user. Other people's emails are left out unless the caller is a
  sysadmin. Checked locally; the live probe confirms it for a real account.
- **CKAN's error answers**, checked locally:

  | Case | Status | `__type` | Detail |
  |---|---|---|---|
  | Add, the username does not exist (or has capitals) | 409 | `Validation Error` | `{"username": ["Not found: User"]}` |
  | Add with a role CKAN does not know | 409 | `Validation Error` | `{"role": ["role does not exist."]}` |
  | Not allowed, or an unknown organisation for a non-sysadmin | 403 | `Authorization Error` | message text |
  | Remove, the username does not exist | 404 | `Not Found Error` | message text |
  | Remove someone who is not a member | 200 | | nothing changes |
  | Add someone again with the same role | 200 | | nothing changes |
  | `user_show` of a missing username | 404 | `Not Found Error` | |

- **No record of membership changes.** The `activity` plugin is not enabled on the live
  catalog. The nginx access log records the call's path, not who made it or whom it
  added.
- **Caching.** Live API answers carry `Cache-Control: public, max-age=0,
  must-revalidate` and `Vary: Cookie`. No cache or CDN shows in the headers (`Server:
  nginx`, no `Via`, `Age` or `X-Cache`).
- **DYNAMO has no user list.** `modelcatalog_admin` is a separate list of catalog-model
  admins. It plays no part here.
- **The sidebar shows every link to everyone.** "Piece approvals" is listed for all
  users, and the page itself says who may act.
- **DYNAMO's pages can be framed.** Neither `ui-react/docker/nginx.conf` nor
  `ui-react/vercel.json` sends `X-Frame-Options` or `frame-ancestors`.

## Proposed design

A new page, **Catalog access** (`/datasets/access`), in the Datasets section of the
sidebar. It is UI only: every call goes from the browser to CKAN with the signed-in
person's own token, as uploads do, and CKAN decides what is allowed. The page's limits
(no Admin role, read-only admin rows) are guard rails against mistakes, not a security
boundary: an organisation admin can already do all of it, and more, through CKAN.

1. **Who sees it.** The sidebar shows **Catalog access** to everyone, like "Piece
   approvals". The page asks CKAN which organisations the person administers
   (`organization_list_for_user?permission=membership`) and shows one of:
   - the organisation picker;
   - "You do not manage any catalog organisation. If you expected to, sign in again:
     an expired session looks the same to the catalog";
   - "Sign in to manage catalog access" for a signed-out visitor;
   - the shared "catalog unreachable" wording, with a Retry button.
2. **Choose an organisation.** The organisations the person administers, with a filter
   box (a sysadmin gets every organisation in the catalog). One at a time. Once chosen,
   a child organisation shows its parent above the member list ("Part of twdb"), from
   the `groups` that `organization_show` returns. (`organization_list_for_user` does not
   return parents.)
3. **See who is in it.** `organization_show?id=<org>&include_users=true`. Each row shows
   the display name, the username and the role.
   - **Editor and member rows** have a role choice (Editor or Member) and **Remove**.
     Remove asks first, with the existing `ConfirmDialog`.
   - **Admin rows are read-only**, marked "Managed in CKAN". The page never removes or
     demotes an admin, so it cannot leave an organisation without one, which CKAN
     itself allows. Every add, role change and removal reads the member list again
     first and refuses if the person is an admin now, so a list that is out of date
     cannot do it either (CKAN's add action overwrites whatever role someone had).
   - **The person's own row is read-only.**
   - A 403 on the list shows "You cannot see this organisation's members", not "no
     members".
   - Two admins at once: the last change wins. The list reloads after every change.
4. **Add people.**
   - **Search.** A search box (`user_list?q=`, debounced, 20 results) for every admin:
     CKAN lets any signed-in user search accounts. Each result shows the display name and
     the username. The whole catalog's users are searched, not only DYNAMO's.
   - **Or type a username.** "Ask them for their DYNAMO username." The value is trimmed
     and lowercased (CKAN refuses capitals), and must match CKAN's username characters
     (`[a-z0-9_-]`, 2 to 100 characters) before anything is sent.
   - **Check before adding.** A typed username that is already in the organisation
     gets a message instead ("ed is already in Alpha Org as Editor", or that admins are
     managed in CKAN). Anyone else is looked up with `user_show` first, and the page
     asks "Add Jane Doe (jdoe) as Editor?". A typo that matches a real stranger shows
     the stranger's name here.
   - **The roles.** **Editor** (the default: "can upload and edit datasets") or
     **Member** ("can read the organisation's private datasets"). Making someone an
     admin stays in CKAN's own pages.
   - **The add.** `organization_member_create` with `{id, username, role}`; the same
     call changes an existing member's role. The list then reloads.
5. **Failures**, in plain words, chosen from the HTTP status, CKAN's `error.__type` and
   the field named in a validation error, never by matching message text. A 200 answer
   with `success: false` counts as a failure.
   - no such account (409 on `username`, or 404 from `user_show`): "No catalog account
     has that username. Ask them to open Datasets, Upload in DYNAMO once, then try
     again.";
   - refused (403): "The catalog refused this change. Your session may have expired:
     sign in again. If it keeps happening, you may not manage this organisation.",
     with a Sign in button;
   - anything else (for example a 409 on `role`, which the page never sends): "The
     catalog could not make this change", with CKAN's status for support;
   - unreachable: the upload page's existing wording.
6. **Where the new user's account comes from.** CKAN can only add an existing account.
   The new user's account is created when they first reach CKAN with their own token:
   opening the upload page or the upload dialog does that, because both ask CKAN for
   their organisations (#522). Nothing in this page creates accounts for other people.
7. **What the added person sees.** The #522 notice re-checks when they come back to the
   page, or when they press Check again, and the organisation appears.
8. **Client rules, in `ckan-api.ts` and `ckan-admin.ts`:**
   - every request: `cache: 'no-store'`, `credentials: 'omit'` (no CKAN cookies),
     `redirect: 'error'` (the token is never forwarded by a redirect);
   - the catalog URL must be `https`, except for `localhost`;
   - the role sent is `editor` or `member`, checked in code, and never a change to an
     admin row;
   - the token and response bodies are never logged;
   - CKAN's answers are reduced to username, display name and role. Emails (which CKAN
     returns to sysadmins from `user_list` and `user_show`) and `email_hash` are dropped
     in the mapper. Every name is rendered as text.
9. **Frame protection.** DYNAMO's pages get `Content-Security-Policy: frame-ancestors
   'self'` and `X-Frame-Options: SAMEORIGIN`, in `docker/nginx.conf` and `vercel.json`,
   so a hostile page cannot frame Catalog access and trick a click. Nothing embeds
   DYNAMO today. In nginx, a `location` that sets its own `add_header` drops the
   server-level ones, so the headers go in each such location.

## Files likely affected

- `ui-react/src/lib/ckan-api.ts` (new): the shared CKAN plumbing moved out of
  `ckan-upload.ts`: `actionUrl`, `requireToken`, the request wrapper with the client
  rules above, and error parsing by status, `__type` and field into a neutral
  `CatalogError`. `UploadError` stays, built on it, so upload code keeps working.
- `ui-react/src/lib/ckan-admin.ts` (new): `listAdministeredOrganizations`,
  `listOrganizationMembers`, `searchCatalogUsers`, `lookUpCatalogUser`, `setMemberRole`
  (add, or change a role: one CKAN action), `removeOrganizationMember`.
- `ui-react/src/hooks/useCatalogAccess.ts` (new): the page's state (organisations,
  chosen organisation, members, pending change, errors).
- `ui-react/src/pages/datasets/CatalogAccessPage.tsx` (new), plus its route in
  `ui-react/src/App.tsx` behind `ProtectedRoute`.
- `ui-react/src/components/layout/Sidebar.tsx`: the **Catalog access** item.
- `ui-react/docker/nginx.conf`, `ui-react/vercel.json`: the frame headers.
- `ui-react/CLAUDE.md` (routing table), `ui-react/README.md`.
- Tests next to each, following the existing `__tests__` folders.

No change to the adapter, the Ensemble Manager, Hasura or CKAN.

## API/schema changes

None in DYNAMO. The CKAN actions used, all existing CKAN 2.11 actions:

| Action | Purpose | Who CKAN allows (checked locally) |
|---|---|---|
| `organization_list_for_user?permission=membership` | Which organisations the person administers | anyone signed in (their own) |
| `organization_show?include_users=true` | Members and roles | the organisation's members, editors, admins; sysadmins |
| `user_list?q=` | Search accounts | anyone signed in |
| `user_show?id=` | Check an account before adding | anyone signed in |
| `organization_member_create` | Add, or change a role | organisation admins (cascading to children), sysadmins |
| `organization_member_delete` | Remove | organisation admins (cascading to children), sysadmins |

## Data flow

```
Catalog access page (admin's token, browser -> CKAN, no-store, no cookies):
  organization_list_for_user?permission=membership -> picker (or an explanation)
  choose org -> organization_show include_users -> member list (admin rows read-only)
  search user_list?q=  or  type username -> user_show -> confirm
      -> organization_member_create {id, username, role: editor|member} -> reload list
  Remove (editor/member row) -> confirm -> organization_member_delete -> reload list
New user's upload page (#522): first visit creates their CKAN account;
  focus / Check again -> organization_list_for_user?permission=create_dataset -> org appears
```

## Step 0: CKAN checks

Writes ran on a local CKAN 2.11.7 (the `ckan-docker.worktrees/64-hierarchy` dev stack,
plugins `hierarchy_display` and `oauth2`, `public_user_details` set to false like live)
with throwaway accounts. Reads marked "live" ran anonymously against
`ckan.tacc.utexas.edu`. Scripts: `ckan_local_users.sh`, `ckan_local_writes.py` and
`ckan_access_probe.py`, kept outside the repository.

| # | Check | Result |
|---|---|---|
| R1 | Who answers access requests | CKAN admins (user, 2026-12-08). Search no longer depends on it (R4) |
| R2 | Which organisations each role is told it manages | `membership`: admins, plus children of a parent they administer; sysadmins get all. `manage_group` wrongly includes editors and members. Design changed |
| R3 | Member list shape and visibility | As in the summary. No emails |
| R4 | Who may look up and search accounts | Anyone signed in, locally. Live: anonymous refused; signed-in confirmation owed (probe) |
| R5 | Live `ckan.auth.*` | `public_user_details`, `user_create_organizations`, `user_create_groups`, `create_unowned_dataset`, `create_user_via_api` all false; cascade setting left at CKAN's default (`admin`) |
| R6 | Sysadmins from a token claim | Not configured on live. Current sysadmin list owed (probe, needs a sysadmin) |
| R7 | CORS preflight from the dev UI | Passes, live |
| R8 | A cache in front of CKAN | None visible, live. Token-then-anonymous repeat owed (probe) |
| R9 | A new account's first bearer call creates its CKAN account | Yes, by the code. Live check with a brand-new account owed (with the #524 test) |
| W1 | Add, change, same role, missing user, capitals | Works; shapes in the summary; capitals are refused as "not found" |
| W2 | Remove; remove a non-member | Works; a non-member is a 200 no-op |
| W3 | Editors, members, outsiders changing members | All refused, 403 |
| W4 | An admin sending `admin` or a junk role | `admin` is accepted (the page never sends it); junk is a 409 |
| W5 | A parent organisation's admin on a child | Allowed: lists, sees and changes the child's members |
| W6 | Cookie-signed-in CKAN user, foreign origin | Not run: outside this page, which sends no cookies |

## CKAN-side follow-ups (not caused by this page)

Found while checking. They exist today, for every client of the catalog, and each is a
separate change in `ckan-docker` with its own approval.

1. **No record of membership changes.** The `activity` plugin is off.
2. **Caching labels.** API answers to signed-in callers are marked `public`. No cache is
   in front of CKAN today (checked live), so this is low priority.

Step 0 also raised two CKAN security notes. They are kept out of this public document,
and the user has accepted them for now (2026-12-08).

## Risks and tradeoffs

- **No audit trail** (accepted for this release, see Decisions). Nothing records who
  granted a membership or when. A wrong grant can be found only by comparing an
  organisation's members with what is expected.
- **The page's limits are not a boundary.** An organisation admin can make anyone an
  admin through CKAN's API (W4). Keeping Admin out of the page only stops mistakes.
- **The user list is the whole catalog.** Search finds every catalog user, not only
  DYNAMO's. Any signed-in CKAN user can already do this through the API. Accepted.
- **A parent admin manages children.** An admin of an umbrella organisation sees and
  changes the members of every organisation under it. That is CKAN's rule, and the
  picker shows each child's parent so it is visible.
- **Expired session.** It looks like "manages nothing" on reads and like a refusal on
  writes. The page's wording says so, and offers sign-in.
- **Two admins at once.** The last change wins.
- **Large organisations.** `organization_show` does not page its users. Fine at today's
  sizes.

## Alternatives considered

- **DYNAMO keeps its own sign-in list** (option B). It would list exactly DYNAMO's users
  with a last-seen time. It was rejected by the user in favour of storing nothing new.
- **A server-side CKAN sysadmin token** in the adapter or the Ensemble Manager, so that
  DYNAMO admins (`modelcatalog_admin`) could grant any organisation. Rejected: it is a
  new, very powerful secret, and it moves the decision of who may grant away from CKAN.
- **Auto-add every new user to a default organisation.** Rejected for now (see #522
  option D): every member of a shared organisation can see all of its private datasets.
- **Show the link only to admins**, from a once-per-session CKAN call. Dropped after
  review. An expired token, an outage and "not an admin" all looked the same, so the link
  vanished without a reason.

## Test plan

- **`ckan-api.ts` and `ckan-admin.ts`, with `fetch` mocked:**
  - every request sends the token to the configured catalog URL only, with `no-store`,
    `credentials: 'omit'` and `redirect: 'error'`;
  - a non-`https`, non-localhost catalog URL is refused;
  - the organisation list asks for `permission=membership`;
  - the query and the username are encoded; the username is trimmed, lowercased and
    checked before sending;
  - `setMemberRole` refuses any role but `editor` and `member`;
  - each row of the error table maps to its message, including a 200 with
    `success: false`, using the recorded CKAN bodies as fixtures;
  - the mappers drop `email`, `email_hash`, `apikey` and other fields.
- **The page:**
  - each of the four states (picker, manages nothing, signed out, unreachable with
    Retry);
  - choosing an organisation lists its members; the filter narrows the picker; a child
    organisation shows its parent above the list;
  - admin rows and the person's own row have no actions;
  - a 403 on the member list shows "cannot see members";
  - search lists names and usernames; a typed username is looked up and confirmed with
    the person's name; Add sends `{id, username, role}` with editor as the default, and
    reloads;
  - change role and Remove work, and Remove confirms first;
  - each failure shows its message, and a 403 offers sign-in;
  - a display name holding HTML or `<script>` is shown as text.
- **The sidebar:** the item shows for everyone.
- **The headers:** a test that both serving configs send `frame-ancestors 'self'`.
- **Dev, after merge:** an admin adds a fresh account as editor, and that account's
  upload page shows the organisation after Check again.

## Documentation plan

- `ui-react/README.md`: a short "Catalog access" note: who can use it, what it can do,
  and that CKAN enforces it.
- `ui-react/CLAUDE.md`: the new route.
- The #522 notice already tells users who to ask.

## Rollout/rollback plan

0. **Step 0**, above. Still owed: the live probe (`ckan_access_probe.py`, run by the
   user) and the brand-new account check. Neither blocks coding; both are needed before
   the merge.
1. **Code** on `feat/catalog-access` (PR #530, which already holds #522), with tests.
2. **Merge to develop**, which deploys to dev, once, on the user's go-ahead. There is
   no switch.
3. **Dev test** with two accounts, as in the test plan.
4. **CKAN-side follow-ups** go to `ckan-docker` as issues, each with its own approval.

**Rollback:** revert the PR. Nothing is stored. Memberships people made stay valid CKAN
memberships. A sysadmin can list and remove them in CKAN.

## Changes after review

- The sidebar link shows for everyone; the page explains. The once-per-session hook,
  and the question about creating accounts for everyone, are gone.
- Corrected: a CKAN call creates only the caller's account. The new user's account
  comes from their own first upload-page visit (#522).
- Admin rows and the person's own row are read-only.
- Remove asks first. Add checks the account and asks first. Usernames are trimmed and
  lowercased.
- Errors map by status, `__type` and field. A 403 suggests an expired session.
- Client rules: `no-store`, no cookies, no redirects, `https` only, roles checked in
  code, emails dropped, names as text.
- Frame protection for DYNAMO's pages.
- Step 0 is a hard gate with recorded results.
- One `setMemberRole` for add and change. Shared CKAN plumbing moves to `ckan-api.ts`.

## Changes during the build

- Every change re-reads the member list and refuses to touch a current admin. Review
  found that the typed-username path could otherwise demote an admin.
- A missing organisation reads "This organisation is no longer in the catalog", not
  the missing-account message.
- `SUPPORT_CONTACT` (from #522) is passed through the Helm chart as
  `components.ui_react.config.support_contact`.

## Changes after step 0

- The organisation list uses `permission=membership`, not `manage_group`, which would
  have listed organisations to editors and members.
- Search is for every admin, not only sysadmins: CKAN lets any signed-in user search.
- The add check always uses `user_show`, which every signed-in user may call.
- Error mapping follows the recorded CKAN answers.
- Child organisations are listed for a parent's admin, with their parent shown.
- The sysadmin-from-a-token-claim risk is gone: live does not configure it.
- The CORS follow-up was dropped: `*.github.io` and `*.netlify.app` are not admitted.

## Open questions

None open.

## Decisions

- 2026-12-08: CKAN only (option A). The user accepts that the user list is the whole
  catalog.
- 2026-12-08: CKAN admins are DYNAMO's admins for this page. Authority stays in CKAN
  through the admin's own token. No new secret.
- 2026-12-08, after review:
  - **Audit:** no audit trail in this release, accepted. Turning on CKAN's `activity`
    plugin is a follow-up in `ckan-docker`.
  - **Who handles access requests:** CKAN admins. After step 0 this no longer decides
    whether search exists: every admin gets it.
  - **Remove and change role:** included, for editor and member rows only.
  - **Frame protection:** nothing embeds DYNAMO today, so the headers go on every page.
- 2026-12-08: write checks run on a local CKAN, not the live catalog (user).
- 2026-12-08: one PR (#530) for #522 and this page, merged once (user).
- 2026-12-08: two CKAN security notes from step 0 are accepted for now, and kept out of
  this document (user).
