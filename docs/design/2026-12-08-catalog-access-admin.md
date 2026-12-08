# Give people catalog access from inside DYNAMO

## Status

**In Review**, 2026-12-08. Revised the same day after a security review and a skeptic
review. Both asked for small changes, not a redesign. Section "Changes after review"
lists what moved.

- The user chose the approach: CKAN only. DYNAMO stores nothing new, and CKAN's admins
  are DYNAMO's admins for this page.
- This follows #522. That fix, on its own branch, tells a user with no organisation who
  to ask. This page is where the person asked can act. #522 must land first (see
  Rollout).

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

- **Uploads already talk to CKAN directly.** `ui-react/src/lib/ckan-upload.ts` calls the
  CKAN action API (`DATA_CATALOG_API`, `https://ckan.tacc.utexas.edu` on dev) from the
  browser with the user's own Tapis token as `Authorization: Bearer`. CKAN's CORS allows
  that header.
- **CKAN accounts are created from a token, the caller's only.** CKAN 2.11.7 runs the
  `oauth2` plugin. It maps a bearer token to a CKAN user, and is expected to create that
  user the first time their token reaches it (`ckanext-oauth2`; not yet confirmed for the
  API bearer path, step 0 R9). A call creates the account of the person who makes it,
  nobody else's. The CKAN username is the Tapis username. The plugin forbids creating
  users through the API (`user_create` is denied).
- **CKAN sysadmin comes from a token claim.** When the plugin creates an account, it makes
  it a sysadmin if the token's group claim holds `CKAN_OAUTH2_SYSADMIN_GROUP_NAME`
  (`oauth2.py`, `create_user_object`). The flag is set only at creation, so a claim taken
  away later probably does not demote anyone (step 0 R6).
- **CKAN answers an unrecognised caller as anonymous.** An expired or unknown token gets
  the anonymous answer, not a 401. For example, `organization_list_for_user` returns an
  empty list, and a write returns 403 "not authorized".
- **Who may manage an organisation is CKAN's rule.**
  - An organisation *admin* can add, change and remove its members, admins included.
  - An *editor* can create and edit datasets.
  - A *member* can read the organisation's private datasets.
  - A CKAN *sysadmin* can do all of this in every organisation.
- **CKAN's user list is closed.** On the live catalog, `user_list` answers an anonymous
  caller with "Access denied", which points to `ckan.auth.public_user_details = false`.
  If so, only sysadmins can list or search users.
- **CKAN keeps no record of membership changes here.** The `activity` plugin is not
  enabled on the live catalog. The nginx access log records the call's path, not who
  made it or whom it added.
- **The catalog is shared.** `ckan.tacc.utexas.edu` serves other projects. Its CORS
  allow-list includes open hosts (`*.github.io`, `*.netlify.app`). API answers carry
  `Cache-Control: public, max-age=0, must-revalidate` and `Vary: Cookie`, not
  `Vary: Authorization`.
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
boundary: an organisation admin can already do all of it, and more, in CKAN.

1. **Who sees it.** The sidebar shows **Catalog access** to everyone, like "Piece
   approvals". The page asks CKAN for the organisations the person manages
   (`organization_list_for_user?permission=manage_group`) and shows one of:
   - the organisation picker;
   - "You do not manage any catalog organisation. If you expected to, sign in again:
     an expired session looks the same to the catalog";
   - "Sign in to manage catalog access" for a signed-out visitor;
   - the shared "catalog unreachable" wording, with a Retry button.
2. **Choose an organisation.** The organisations the person manages, with a filter box
   (a sysadmin gets every organisation in the catalog). One at a time. Child
   organisations appear as CKAN lists them (step 0 R2 and W5).
3. **See who is in it.** `organization_show?id=<org>&include_users=true`. Each row shows
   the display name, the username and the role.
   - **Editor and member rows** have a role choice (Editor or Member) and **Remove**.
     Remove asks first, with the existing `ConfirmDialog`.
   - **Admin rows are read-only**, marked "Managed in CKAN". The page never removes or
     demotes an admin, so it cannot leave an organisation without one.
   - **The person's own row is read-only.**
   - If CKAN returns no `users` list, the page says "You cannot see this organisation's
     members", not "no members".
   - Two admins at once: the last change wins. The list reloads after every change.
4. **Add people.**
   - **The username.** A **Username** field: "Ask them for their DYNAMO username." The
     value is trimmed and lowercased, and must match CKAN's username characters
     (`[a-z0-9_-]`, 2 to 100 characters) before anything is sent.
   - **Check before adding.** The page looks the account up with `user_show?id=<name>`,
     if CKAN lets organisation admins do so (step 0 R4), and asks "Add Jane Doe
     (jdoe) as Editor?". If CKAN refuses the lookup, it asks "Add exactly `jdoe` as
     Editor?". A typo that matches a real stranger is caught here.
   - **Search.** A search box (`user_list?q=`, debounced) for sysadmins, who are the
     people who handle access requests (Decisions). For anyone CKAN refuses, the page
     shows only the Username field. Nobody but a sysadmin can search this catalog.
   - **The roles.** **Editor** (the default: "can upload and edit datasets") or
     **Member** ("can read the organisation's private datasets"). Making someone an
     admin stays in CKAN's own pages.
   - **The add.** `organization_member_create` with `{id, username, role}`; it also
     changes an existing member's role. The list then reloads.
5. **Failures**, in plain words, chosen from the HTTP status and CKAN's `error.__type`
   (`NotFound`, `ValidationError`, `NotAuthorized`), never by matching CKAN's message
   text. A 200 answer with `success: false` counts as a failure.
   - no such account: "No catalog account has that username. Ask them to open Datasets,
     Upload in DYNAMO once, then try again." The same words cover any not-found answer,
     so the page says no more than CKAN's own pages do about which usernames exist;
   - refused (403): "The catalog refused this change. Your session may have expired:
     sign in again. If it keeps happening, you may not manage this organisation.",
     with a Sign in button;
   - unreachable: the upload page's existing wording.
6. **Where the new user's account comes from.** CKAN can only add an existing account.
   The new user's account is created when they first reach CKAN with their own token:
   opening the upload page or the upload dialog does that, because both ask CKAN for
   their organisations (#522). Nothing in this page creates accounts for other people.
7. **What the added person sees.** The #522 notice re-checks when they come back to the
   page, or when they press Check again, and the organisation appears.
8. **Client rules, in `ckan-admin.ts`:**
   - every request: `cache: 'no-store'`, `credentials: 'omit'` (no CKAN cookies),
     `redirect: 'error'` (the token is never forwarded by a redirect);
   - the catalog URL must be `https`, except for `localhost`;
   - the role sent is `editor` or `member`, checked in code, and never a change to an
     admin row;
   - the token and response bodies are never logged;
   - CKAN's answers are reduced to username, display name and role. Emails, which CKAN
     returns to sysadmins, are dropped in the mapper. Every name is rendered as text.
9. **Frame protection.** DYNAMO's pages get `Content-Security-Policy: frame-ancestors
   'self'` and `X-Frame-Options: SAMEORIGIN`, in `docker/nginx.conf` and `vercel.json`,
   so a hostile page cannot frame Catalog access and trick a click. Nothing embeds
   DYNAMO today (Decisions).
   In nginx, a `location` that sets its own `add_header` drops the server-level ones,
   so the headers go in each such location.

## Files likely affected

- `ui-react/src/lib/ckan-api.ts` (new): the shared CKAN plumbing moved out of
  `ckan-upload.ts`: `actionUrl`, `requireToken`, the request wrapper with the client
  rules above, and error parsing by status and `__type` into a neutral `CatalogError`.
  `UploadError` stays, built on it, so upload code keeps working.
- `ui-react/src/lib/ckan-admin.ts` (new): `listManagedOrganizations`,
  `listOrganizationMembers`, `lookUpCatalogUser`, `setMemberRole` (add, or change a
  role: one CKAN action), `removeOrganizationMember`, and `searchCatalogUsers` (it
  reports "cannot search" apart from "no matches").
- `ui-react/src/hooks/useCatalogAccess.ts` (new): the page's state (managed
  organisations, chosen organisation, members, pending change, errors).
- `ui-react/src/pages/datasets/CatalogAccessPage.tsx` (new), plus its route in
  `ui-react/src/App.tsx` behind `ProtectedRoute`.
- `ui-react/src/components/layout/Sidebar.tsx`: the **Catalog access** item.
- `ui-react/docker/nginx.conf`, `ui-react/vercel.json`: the frame headers.
- `ui-react/CLAUDE.md` (routing table), `ui-react/README.md`.
- Tests next to each, following the existing `__tests__` folders.

No change to the adapter, the Ensemble Manager, Hasura or CKAN.

## API/schema changes

None in DYNAMO. The CKAN actions used, all existing CKAN 2.11 actions:

| Action | Purpose | Who CKAN allows (to confirm in step 0) |
|---|---|---|
| `organization_list_for_user?permission=manage_group` | Which organisations the person manages | anyone signed in (their own) |
| `organization_show?include_users=true` | Members and roles | anyone who can read the organisation |
| `user_show?id=` | Check an account before adding | unknown for organisation admins |
| `user_list?q=` | Search accounts | sysadmins only, on this catalog |
| `organization_member_create` | Add, or change a role | organisation admins, sysadmins |
| `organization_member_delete` | Remove | organisation admins, sysadmins |

## Data flow

```
Catalog access page (admin's token, browser -> CKAN, no-store, no cookies):
  organization_list_for_user?permission=manage_group -> picker (or an explanation)
  choose org -> organization_show include_users -> member list (admin rows read-only)
  type username -> user_show (if allowed) -> confirm -> organization_member_create
      {id, username, role: editor|member} -> reload list
  Remove (editor/member row) -> confirm -> organization_member_delete -> reload list
New user's upload page (#522): first visit creates their CKAN account;
  focus / Check again -> organization_list_for_user?permission=create_dataset -> org appears
```

## Step 0: CKAN facts to confirm before coding

A hard gate. Reads use real tokens from the environment, never pasted into commands or
notes. Writes run on a local CKAN stack from a `ckan-docker.worktrees/` checkout (the
`ckan-docker` clone holds the user's own work and is not touched), or as one throwaway
membership on the live catalog with the user's approval. Before any live write, the
member list of the organisation is saved to the scratchpad.

| # | Check | Pass | If it fails |
|---|---|---|---|
| R1 | Who answers dso@tacc.utexas.edu requests, and are they sysadmins or admins of the project organisations? | They are one or the other | The page helps nobody who gets the #522 email. Stop and decide |
| R2 | What `manage_group` returns for a sysadmin, an organisation admin and an admin of a parent organisation | Each sees the organisations they manage | Adjust the picker, and how it shows children |
| R3 | The `include_users` answer: fields, role names, what a plain member sees | Names and roles present | Adjust the mapper |
| R4 | Whether an organisation admin may call `user_show` and `user_list` | Recorded either way | Decides the confirm wording and whether search exists |
| R5 | The live `ckan.auth.*` settings (`public_user_details`, `user_create_organizations`, `user_create_groups`, `roles_that_cascade_to_sub_groups`) | Recorded | Raise anything surprising before rollout |
| R6 | `CKAN_OAUTH2_SYSADMIN_GROUP_NAME`, the group claim, the current sysadmins, and whether the flag changes on later logins | Recorded | A follow-up in ckan-docker, not this PR |
| R7 | CORS preflight for a JSON POST with `Authorization` from the dev and prod UI origins | Allowed | The page cannot write. Fix CORS first |
| R8 | Any cache or CDN in front of CKAN (`Via`, `X-Cache`, and whether token A's answer is served to token B) | None, or keyed per caller | Stop: member lists could leak between users |
| R9 | A brand-new Tapis account's first bearer call creates its CKAN account | Created | The add flow cannot work as written. Revisit item 6 |
| W1 | `organization_member_create`: add, change role, same role again, missing user. Status and `__type` for each | Shapes recorded | Adjust error mapping |
| W2 | `organization_member_delete` of a non-member | Shape recorded | Adjust error mapping |
| W3 | An editor and a plain member calling create and delete | Both refused | Stop: CKAN is not the gate the design relies on |
| W4 | An organisation admin sending `role: admin` and a junk role | Recorded | Documents the real boundary |
| W5 | A parent organisation's admin acting on a child organisation | Recorded | Decides whether children are listed |
| W6 | A cookie-signed-in CKAN user, from an allow-listed foreign origin, posting `organization_member_create` | Refused (CSRF) | A CKAN problem that exists today. Raise it before rollout |

The #524 fresh-account test, still owed, can share an account with R9.

## Risks and tradeoffs

- **No audit trail (accepted for this release, see Decisions).** Nothing records who granted
  a membership or when. A wrong grant can be found only by comparing an organisation's
  members with what is expected. CKAN's `activity` plugin would fix it. It is a CKAN
  deployment change, in `ckan-docker`.
- **The page's limits are not a boundary.** An organisation admin can already make
  anyone an admin, from CKAN's pages or the API. Keeping Admin out of the page only
  stops mistakes.
- **Sysadmin from a token claim.** Anyone holding the configured Tapis group becomes a
  CKAN sysadmin on first sight, and sysadmins manage every organisation. This exists
  today, for uploads too. Step 0 R6 records who holds it.
- **Search for sysadmins only.** Everyone else adds people by exact username. Accepted
  with the CKAN-only choice.
- **The user list is the whole catalog.** A sysadmin's search finds every catalog user,
  not only DYNAMO's. Accepted. The browser receives the emails CKAN returns, and the page
  drops them.
- **Shared catalog settings.** The open CORS hosts and the missing `Vary: Authorization`
  are CKAN-side. The page protects itself with `no-store` and no cookies; the CKAN-side
  fixes are follow-ups.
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
  vanished without a reason. The call also created a CKAN account for every DYNAMO user
  as a side effect of a sidebar check.

## Test plan

- **`ckan-api.ts` and `ckan-admin.ts`, with `fetch` mocked:**
  - every request sends the token to the configured catalog URL only, with `no-store`,
    `credentials: 'omit'` and `redirect: 'error'`;
  - a non-`https`, non-localhost catalog URL is refused;
  - the query and the username are encoded;
  - the username is trimmed, lowercased and checked before sending;
  - `setMemberRole` refuses any role but `editor` and `member`;
  - errors map by status and `__type`, including a 200 with `success: false`;
  - "cannot search" is told apart from "no matches";
  - the member mapper drops emails and other fields.
- **The page:**
  - each of the four states (picker, manages nothing, signed out, unreachable with
    Retry);
  - choosing an organisation lists its members; the filter narrows the picker;
  - admin rows and the person's own row have no actions;
  - a missing `users` list shows "cannot see members";
  - Add confirms first (with a name when the lookup works, the bare username when it
    does not), sends `{id, username, role}` with editor as the default, and reloads;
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

0. **Step 0**, above. Any write needs approval.
1. **#522 merges first.** This page depends on its re-check, and on its upload page
   creating the new user's CKAN account.
2. **Code** on `feat/catalog-access-admin`, rebased on develop after #522, with tests,
   as one PR.
3. **Merge to develop**, which deploys to dev, on your go-ahead. There is no switch.
4. **Dev test** with two accounts, as in the test plan.
5. **CKAN-side follow-ups**, as issues in `ckan-docker`, each with its own approval:
   the `activity` plugin; `Vary: Authorization` or `Cache-Control: private` on `/api/`;
   dropping the open hosts from the CORS allow-list; re-checking the sysadmin flag on
   login.

**Rollback:** revert the PR. Nothing is stored. Memberships people made stay valid CKAN
memberships. A sysadmin can list and remove them in CKAN.

## Changes after review

- The sidebar link shows for everyone; the page explains. The once-per-session hook,
  and the question about creating accounts for everyone, are gone.
- Corrected: a CKAN call creates only the caller's account. The new user's account
  comes from their own first upload-page visit (#522).
- Admin rows and the person's own row are read-only, so the page cannot leave an
  organisation without an admin.
- Remove asks first. Add checks the account and asks first. Usernames are trimmed and
  lowercased.
- Errors map by status and `__type`. A 403 suggests an expired session.
- Client rules: `no-store`, no cookies, no redirects, `https` only, roles checked in
  code, emails dropped, names as text.
- Frame protection for DYNAMO's pages.
- Search is built only if the people who handle requests are sysadmins.
- Step 0 is a hard gate with pass and fail outcomes.
- One `setMemberRole` for add and change. Shared CKAN plumbing moves to `ckan-api.ts`.

## Open questions

None open. The four review questions are answered under Decisions.

## Decisions

- 2026-12-08: CKAN only (option A). The user accepts that the user list is the whole
  catalog, and that only sysadmins can browse it.
- 2026-12-08: CKAN admins are DYNAMO's admins for this page. Authority stays in CKAN
  through the admin's own token. No new secret.
- 2026-12-08, after review:
  - **Audit:** no audit trail in this release, accepted. Turning on CKAN's `activity`
    plugin is a follow-up in `ckan-docker`.
  - **Who handles access requests:** CKAN admins, read as CKAN sysadmins. So the search
    box is built. Step 0 R4 and R6 confirm it. If they turn out to be organisation
    admins only, search is left out.
  - **Remove and change role:** included, for editor and member rows only.
  - **Frame protection:** nothing embeds DYNAMO today, so the headers go on every page.
