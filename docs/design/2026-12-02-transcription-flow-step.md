# Transcribe recordings as a DYNAMO flow step

_Revised 2026-12-02 (second pass): the three reviewer verdicts (architect, skeptic, security, all REVISE)
are folded in. The user's answers of 2026-12-02 and the local media collection are kept._

## Status

**Approved** 2026-12-02 by the user ("continue with your recommendations"), after the Phase 0 results.
Now **Implementing**: Phase 0 done; Phase 1 (whisper app 0.2.x, repo branch `transcribe-folder`) built and
registered as the test app `whisper-transcription-folder`; Phase 2 (adapter) next.

Done so far, outside the code work: the media was collected by hand and uploaded to two private CKAN
datasets (see Decisions).

**Verification scope.** Code claims marked "verified 2026-12-02" were checked in this pass against the
worktree `svo-adapter-service/` (paths below are under it). Claims marked "carried" come from the first
draft and were **not** re-checked in this pass. The whisper app claims were checked earlier in
`/Users/wmobley/Documents/Github/sites-and-stories/whipser-container`, and are not re-checked here.
The base commit (`origin/develop`) is **UNVERIFIED** (git could not be run in this review).

Legend.
- **UNVERIFIED**: not confirmed in code or data.
- **[ASSUMPTION — confirm]**: inferred; the user must answer before approval.
- **Proposed**: a design choice not yet confirmed by the user. Every new choice in this revision is
  Proposed unless the Decisions section says otherwise.

Related specs: `2026-11-19-flows-as-models.md` (the flow model and phase A's app-piece step),
`2026-11-20-flow-setting-schemas.md` (settings, secrets, visibility).

### What changed since the draft

Second pass (2026-12-02, reviewer synthesis). Three reviewers said REVISE. The changes:

- **New Phase 0 spike, before any adapter work.** Run the new whisper app by hand, as a plain Tapis job,
  on four local files (see Phase 0). Results set `maxMinutes` and decide one job or batches. External
  run: needs the user's approval.
- **Token renewal for app steps is required for Phase 4.** It has no off switch for Phase 4. It mirrors
  the model stage's 401 retry and keeper fetch. Fails closed when the keeper is not configured.
- **Directory-valued output.** A declared folder output is added, so ingest reads only the transcripts.
  `report.json` is a separate declared file.
- **`max_bytes` moved.** It is no longer on `FlowCollectionIn`. It is a per-input map on the flow row,
  checked against a new server cap. The approval question is answered (see Current code).
- **Gather robustness.** Retry and resume for partial files, a longer limit for this input, and a
  measured 1.5 GiB CKAN download in Phase 0.
- **Quality gate.** A report row per file. Failed, empty and likely-hallucinated transcripts are
  excluded and named. A word-error-rate check against captions gates the full run.
- **Step 0 expanded.** Adds the Hugging Face usage-log check, the registered Tapis app `0.1.5`, the old
  job archives on ls6, forks and PR refs, and a cache purge. Notes the `--hf-token` process-listing leak.
- **Job hardening, gather binding, publish gate, private-data handling, abuse limits, audit.** New
  Proposed sections (Phase 1, Phase 2, Phase 4, Privacy and data handling).
- **PDFs: Option B stays for v1.** The reason is corrected (see Phase 3).
- **Two disagreements recorded** (one job or batches; image tag policy). See Decisions, "Review outcome".
- **Blocking list.** Allocation (Q11) and analyst access (Q12) moved to the blocking list. See
  Open questions.
- **Generality** is marked untested. No second audio dataset exists yet.

First-pass changes, kept for the record:
- **Media is in hand.** The 32 Granicus MP4s, 31 m4a recordings and 32 PDFs were collected by hand.
  The platform never contacts Granicus, YouTube or Drive.
- **The source is two private CKAN datasets,** not the link-only catalog dataset.
- **Size.** The recordings total 12.8 GiB, above the 5 GiB gather default.
- **One JSON transcript per recording.** The earlier `.txt` + `.json` pair is dropped.
- **Speaker labels** stay off for v1 (Proposed). Ingest never reads them (verified in library, carried).

### Summary

The step lets a DYNAMO flow take a folder of audio and video recordings, transcribe each one with a
Whisper app on ls6, and pass the transcripts to a Semantic-Sensemaking flow. The first test is the
Marshall Fire corpus: 63 recordings (about 61 hours, 12.8 GiB) in one private CKAN dataset, and 32 PDFs
in another.

Before any code, the committed Hugging Face token must be revoked, and its history removed. The v1
design is one JSON transcript per recording, with no speaker labels. The GPU job's time limit comes from
a measured speed. A short spike (Phase 0) measures it first. Nothing has been built.

## Objective

Let a DYNAMO flow take a dataset of audio or video files, transcribe each file, and hand the
transcripts to an existing Semantic-Sensemaking flow (Dictionary, Narrative or Formulation).

The step is general. Any collection of audio or video files, from any catalog dataset, can feed any
downstream flow that reads text documents. Nothing in the step is specific to the Marshall Fire corpus.
**Generality is untested:** no second audio dataset exists yet.

The first target reads two private CKAN datasets in `socio-sensing-disaster-recovery`:

- `marshall-fire-recovery-corpus-recordings`: 63 media files (32 MP4 and 31 m4a, 12.8 GiB). This is the
  transcription source.
- `marshall-fire-recovery-corpus-documents`: 32 PDFs. The analysis flow reads these directly.

The link-only dataset `marshall-fire-recovery-meetings-and-videos-corpus`
(`https://ckan.tacc.utexas.edu/dataset/marshall-fire-recovery-meetings-and-videos-corpus`) is no longer
the source. Its metadata fixes are a follow-up item (see Dataset readiness).

## User need

- **Primary user:** the user (wmobley), as flow author and operator, and the analysts who run flows
  from a modeling thread. Analysts know the subject (here, Marshall Fire recovery meetings). They do
  not write code and do not know the pieces' internals.
- **Secondary user:** a data scientist who builds the transcribe-then-analyse flows and sets their
  defaults. The author chooses which recordings a flow reads and sets the size limit.
- **Secondary user:** an operator who registers the Tapis app and holds the Hugging Face token.
  **[ASSUMPTION — confirm.]** (The user holds the token today; see Step 0.)
- **Access rule (Proposed).** An analyst who runs the flow must be a member of the source org
  `socio-sensing-disaster-recovery` with at least the read-only member role. Prefer member over
  editor. A non-member's run gets **403 at gather** (carried; the gather reads with the runner's token).
  The analyst must be told this in advance. See Open question 12.
- **Job-to-be-done:** turn a set of recorded meetings into searchable, analysable text, and run the
  existing Semantic-Sensemaking analysis on it, from a thread, without a one-off script.
- **Current pain:**
  - Transcription is not part of DYNAMO. It would be a one-off run outside the system. The user has
    said the system "should be set up for it" (2026-12-02).
  - The Whisper app takes one file per job. Each job waits in the ls6 queue on its own. Queue waits were
    observed at 20 minutes to 18 hours (user report, `dynamo-modflow6-tapis-run-timings` in the user's
    notes; **UNVERIFIED** here).
  - The source files are not text. The link-only catalog dataset held 65 resources: 32 MP4 links, 9
    YouTube or Drive links, 14 HTML pages and 10 PDFs (verified on CKAN with `package_show`,
    2026-12-02). See Appendix, contradiction 4, on the 9 versus 13 count.
  - **The Granicus links refuse scripts (resolved by hand).** All 32 Granicus URLs returned HTTP 403
    from CloudFront to scripted requests (verified 2026-12-02). The user downloaded the files in a
    browser. The platform never contacts Granicus.
- **Definition of success:**
  - A thread with the Marshall Fire recordings bound to a transcribe-then-analyse flow runs to the end,
    with no manual step after the run is started and approved.
  - Each recording has a transcript, with its timestamps, in the run's results. Any recording that failed
    or was excluded is named in the run's report.
  - The downstream flow reads those transcripts as documents and produces its normal report.
  - The same flow, bound to another audio dataset, runs with no code change. **[ASSUMPTION — confirm.]**

## Current code/system summary

All paths are under the worktree `svo-adapter-service/` unless stated. "Verified 2026-12-02" means read
in this pass.

**Flow collection inputs**

- A flow input the flow marks in `thread_bindings.collections` takes a collection: many files bound to
  one input. `app/main.py` `_flow_collections`, lines 2705-2749, checks the marker (2714) and the cap
  `flow_collection_max_resources` (2731). Verified 2026-12-02.
- The request model is `FlowCollectionIn` with `label` and `resources` (`app/models.py:138-144`).
  `extra="forbid"` is at line 142. Verified 2026-12-02.
- **Verified gap:** `FlowCollectionIn` has no `max_bytes` field. The gather task reads
  `collection.get("max_bytes")` (`app/tapis.py:965`), and falls back to `flow_collection_max_bytes`,
  5 GiB (`app/config.py:69`). No request model or route sets it. A runner or author cannot raise the
  limit today. **The 12.8 GiB recordings collection cannot run today.** Verified 2026-12-02.
- The plan builds each collection dict at `app/main.py:3305-3312`. That is where a per-input size value
  would be copied in. Verified 2026-12-02.
- Gather task (`app/tapis.py` `_gather_task`, 956-988): a function task. Its time limit is 6 hours
  (`app/gather_piece.py:28`, verified). It writes each resource into `<staging>/inputs/<gather id>/`,
  where the gather id is `gather-1`, `gather-2`, and so on (`app/gather_piece.py:63`, verified).
  **This differs from the brief**, which says `inputs/<input>/`. See Appendix, contradiction 1.
- Gather fetches **every** resource it is given. It has no file-type filter (carried; grep of
  `gather_piece.py` and `gather_fetch.py` found only upload headers).
- Byte budget: `Budget` counts bytes received, not the declared Content-Length
  (`app/gather_fetch.py:280-291`, verified). It stops at the limit with `GATHER_TOO_LARGE`.
- **Retry.** `gather_fetch.py:59` classifies a failure as "worth trying again" (5xx, 408, 429, network).
  `gather_fetch.py:219` uses the same status set. **No retry loop was found in this pass.** Whether any
  caller retries a resource is **UNVERIFIED**. Resume of a partial file is not present.
- Link rules (`app/gather_fetch.py` `check_url`, 69-117, carried): `https` only, port 443, no fragment, no
  space or control character, at most 2000 characters, host must be a plain ASCII name or an IP. The
  public-address rule (`resolve_public`) is applied at fetch time (carried).
  **UNVERIFIED** whether the CKAN resource URLs of the two new datasets pass these rules.
- **Token rule.** Only the catalog host gets the runner's token (`flow_collection_catalog_host`,
  `app/config.py:77-80`; passed to the gather spec at `app/tapis.py:981`; both verified 2026-12-02). The
  enforcement inside `gather_piece.py` was **not re-read** in this pass (carried).
- Tapis-system collections are off by default (`flow_collection_tapis_systems`, empty,
  `app/config.py:74`, verified).
- Resource time limit: `flow_collection_resource_seconds`, 1800 s per file (`app/config.py:76`, verified).
- **Who may plan a collection.** The plan request carries the resource list (`FlowCollectionIn`). Each
  URL is checked for form (`main.py:2738-2742`, verified). **Nothing in the adapter ties the list to the
  thread's bound dataset** (verified by reading the check; the UI's behaviour is **UNVERIFIED**).

**App pieces in a flow**

- An app piece in a flow runs as a hosted function (`app/app_piece.py`, template at lines 19-162). It
  submits the Tapis job, polls it, and finds each declared output in the job archive by file name, or
  hands on the archive folder when none is declared (`app_piece.py:1-7`, verified).
- The app piece's function task gets exactly three inputs from the flow: `TAPIS_BASE_URL`, `TAPIS_TOKEN`
  and `ALLOCATION` (`app/tapis.py:868-869`, verified). It does **not** get `TOKEN_URL` or a fetch
  credential today.
- It sends the runner's token as `X-Tapis-Token` (`app_piece.py:48`, verified). `TAPIS_TOKEN` is read
  at `app_piece.py:37`.
- **It does not renew the token.** On 401 or 403 it stops at once (`app_piece.py:55-58`, verified). Its
  header says: "a job that outlasts the runner's Tapis token cannot be followed to its end"
  (`app_piece.py:10-12`, verified).
- The model stage renews through the keeper: `tapis.py:418-454` (fetch snippet, `TOKEN_URL`,
  `TOKEN_FETCH_TOKEN`, 20-fetch cap, 401/404/429 stop); `tapis.py:470-474` (one retry on 401, 403 ends the
  stage). Verified 2026-12-02. The keeper's server side is `app/poller.py` `renew_stored_token`
  (598-627, verified; renewal cap at 607, failure event at 613).
- **Keeper config.** The keeper needs `run_token_enabled`, run signals and at least one Fernet key
  (`app/config.py:107-116`, verified). Its hard stop is 72 h from dispatch
  (`config.py:125`, verified). Renewals per run are capped at 12 (`config.py:127`, verified).
- **Model-stage timeout.** `model_task_max_exec_seconds` is 172800 s = 48 h (`app/config.py:133`,
  verified). It is also the app piece's function-task `max_exec_time` (`app/tapis.py:926`, verified).
  **The queue wait and the run must fit inside it together.**
- Submit is not retried (`app_piece.py:97-102`, verified). This is deliberate, so a job is not run twice.
- `archiveOnAppError` is set true on submit (`app_piece.py:91`, verified). The archive of a failed job
  may exist, but **the piece never reads it on FAILED** (`app_piece.py:121-122`, verified). Whether Tapis
  keeps the archive of a timed-out job is **UNVERIFIED**.
- **Output listing and directories.** The archive listing runs only when some output declares a file
  (`app_piece.py:132`, verified). Directory entries are dropped (`app_piece.py:139`, verified). **So a
  folder cannot be matched as an output today.** With no declared file, the output is the whole archive
  folder (`app_piece.py:145-147`, verified). That folder holds launch files, logs and `report.json`.
- **Declared output names.** `OUTPUT_FILE_PATTERN` is at `app/tapis.py:239` (verified). It allows `:`,
  `*`, `?`, `[]`, `{}`, and forbids `/`. The check is at `tapis.py:248-249` (verified). A folder name
  with `/` cannot be declared.
- One `sourceUrl` per declared file input (`app_piece.py:81-88`, verified). **UNVERIFIED** whether Tapis
  takes a folder as a file input.
- Each app step is trusted only if it is built-in, approved, or the runner's own piece (`app/main.py`
  `_step_untrusted`, 4234-4247, verified). An app piece counts only when the caller owns it, or it is a
  seeded piece with no owner and no `mint_etl_process_id` (4242-4246, verified). **An app piece has no
  content-hash approval today** (see below).

**Secrets**

- A secret is handed only to a stored-source function piece that has an entrypoint in a flow
  (`app/step_secrets.py:194-214`, verified). An app piece is refused a secret: "a piece that runs as a
  Tapis app cannot be given a secret" (`step_secrets.py:208-209`, verified).
- `_INPUT_SECRET_PARAMS` (`app/tapis.py:1078-1080`, verified) lists `tapis_token`, `token_url`,
  `token_fetch_token`, `token_fetch_expires`, `signal_token` and others. The guard at `tapis.py:863`
  refuses an app step that binds env to these names, **except `tapis_token`** (`- {"tapis_token"}`). The
  guard at `tapis.py:887` refuses a file input from one of them. **Gap (verified in code):** an env
  binding to `tapis_token` is not refused at line 863. Whether it reaches the job's environment depends
  on the piece's `env_keys`, which was **not** traced end to end (**UNVERIFIED**). See Phase 1 and Phase 2.
- So **no app piece can receive a stored secret today.** That rules out the Hugging Face token as an
  app-step secret in v1.

**Approval and integrity of flows (answers the architect's question)**

- **Verified 2026-12-02:** the adapter has **no flow-level approval or hash**. A grep of `app/` for
  approval terms found approval only for stored piece source (`main.py:1509-1542`, `1747-1806`). The
  flow runner has no approval hash (`app/flow_run.py`, grep: none).
- The stored-source approval hash (`stored_source.py:235-241`, verified) covers the piece's source, its
  function, its run arguments, its declared arguments, its secrets, and its statement of where it sends
  data. It does **not** cover a flow row.
- `thread_bindings` is read from the flow row (`app/main.py:2613`, verified). **So `thread_bindings`,
  including `collections`, is covered by no approval hash today.** The proposed `max_bytes` map would
  not be covered either. Proposed fix in Phase 2.
- An app piece's approval is **not** a content hash. It is the owner rule (`main.py:4242-4246`). So a
  "digest in the approval hash" for app pieces (Decision B) needs a new mechanism. It does not exist yet.

**Semantic-Sensemaking ingest (carried from the library check)**

- Readers are keyed by suffix: `.txt`, `.md`, `.json`, `.docx`, `.pdf`
  (`Semantic-Sensemaking/src/semantic_sensemaking/corpus/readers.py:37-41`). Other suffixes are reported
  as "unsupported format" (`readers.py:65`).
- **The `.json` reader.** `corpus/json_text.py` `extract_json_text` (lines 12-25) takes the top-level
  `text` first, if it is longer than 100 characters. Otherwise it takes `chunks[].text`. Otherwise it
  takes `speakers[].text`. So when `text` is present, speaker labels are never reached.
- **UNVERIFIED** whether ingest accepts a `tapis://` folder as an input, or skips a non-transcript
  `.json`. Both must be checked before Phase 3.

**Thread flow inputs**

- `thread_bindings.collections` is validated in `app/flow_graph.py` `_check_thread_bindings`
  (542-557, verified). A thread binds several datasets to one input only for a model, not for a flow
  (`FLOW_FANOUT_UNSUPPORTED`, carried from the flows-as-models spec).
- Gather of a second collection: the adapter supports several collections in one plan
  (`main.py:2748-2749`, verified; `tapis.py:1287-1288`, verified; `flow_graph.py:553-557`, verified).

**The Whisper app (checked earlier, carried, not re-checked here)**

- `app.json`: id `whisper-transcription`, version `0.1.5-sha-4d54954`, Singularity runtime, image
  `docker://ghcr.io/in-for-disaster-analytics/whipser-container:sha-4d54954`, system `ls6`, queue
  `gpu-a100-small`, one REQUIRED file input "Audio File", `maxMinutes` 60, `memoryMB` 10000,
  `strictFileInputs` true.
- `appArgs`: `min_speakers` is REQUIRED. So diarization always runs, and `HF_TOKEN` is always required.
- **A literal Hugging Face token is committed** as the `arg` of the `HF_TOKEN` app argument (`app.json`).
  It is not copied into this spec.
- `run.sh` line 7 echoes the token to the job log. `run.sh:32` also passes it as `--hf-token`, which
  shows in the process listing.
- `run.sh` converts only MP3 to WAV. Whether `insanely-fast-whisper` reads MP4 or m4a directly is
  **UNVERIFIED**.
- The image installs `ffmpeg` (`Dockerfile` line 5). The Dockerfile does not embed the token (verified
  by security reviewer).
- `archiveFilter.includeLaunchFiles` is true (`app.json`).
- The image tag is a pinned `sha-` tag. A pinned `sha-` tag was pruned once and caused exit 127 in the
  analysis app (`subside-analysis-app-image-tag-exit127`).
- The app `0.1.5` is registered on Tapis and **carries the token as an argument default** (security
  reviewer; **UNVERIFIED** here, check the registered app).

## Proposed design

The design has these parts, in order: Step 0 (hard prerequisite), Phase 0 (spike), then Phases 1-5.
Nothing after Step 0 starts until Step 0 is done.

### Step 0 — prerequisites (before any code)

**Corrected 2026-12-02 after a check of the repo history (read-only, no token printed).** There are TWO
Hugging Face tokens, not one:

- **Token A** (the `HF_TOKEN` default in `app.json`) was **never committed**. It is only in an uncommitted
  local edit of `app.json` in the user's clone, and in the **registered public Tapis app**
  `whisper-transcription` `0.1.5-sha-4d54954` on the `portals` tenant, **owned by `mosorio`**
  (`isPublic` true; its `HF_TOKEN` arg default is the token). **The user confirmed it is revoked
  (2026-12-02).** No git scrub is needed for it.
- **Token B** is a **different** token, hard-coded in `run.sh` in commits from 2024-12-03 (`a6ebbca`) to
  2025-08-22 (`3231f72`). It is not in the current `run.sh`, but it **is in the public git history**.
  Its owner is unknown. **It must be revoked** by its owner; a history scrub afterwards is optional.
- The user has **no** whisper jobs of their own on `portals` (jobs list, 2026-12-02), so there are no ls6
  archives of the user's to sweep. Older jobs belong to their owners (likely `mosorio`).

Remaining Step 0 actions:

1. ~~Revoke token A~~ — done (user, 2026-12-02). Check its usage log at Hugging Face and record the result.
2. **Ask `mosorio`** (app owner) to remove the `HF_TOKEN` default from `whisper-transcription` 0.1.5, or
   disable that version. Only the owner or a Tapis admin can change it.
3. **Find the owner of token B and have it revoked.** Optional afterwards: scrub history, check forks,
   ask GitHub to purge cached SHAs.
4. **Owners of past whisper jobs** sweep their own ls6 archives (the old `run.sh` echoed the token into
   every job log).
5. The new app version (Phase 1) drops the echo (`run.sh:7`), the `--hf-token` argument (`run.sh:32`) and
   the `HF_TOKEN` argument; secret-scan before merge.

- Revocation stops future use only; a copy taken earlier cannot be recalled.
- Phase 0 and Phase 1 may proceed now that token A is revoked; items 2-4 are owed to other people and do not
  block the new app version, which carries no token.
- Precedent: the Earthdata password was rotated and history scrubbed in the same way (user memory,
  `walkthrough-earthdata-secret-leak`).

**Corpus facts (measured 2026-12-02, carried)**

| Item | Count | Size | Source | Notes |
|---|---|---|---|---|
| Granicus MP4 | 32 | 10.9 GiB | Granicus archive | Downloaded by the user in a browser |
| m4a audio | 31 | about 1.9 GiB (derived: 12.8 minus 10.9) | 13 from the catalog's YouTube and Drive links; 18 more Boulder County YouTube meetings found by search | About 40.8 h for the first 45 files, 20.0 h for the 18 added |
| PDFs | 32 | not recorded | Saved HTML pages and linked documents | In the documents dataset |

- Recordings total: 63 files, 12.8 GiB, about 61 hours.
- No m4a duplicates an MP4. True duplicates were skipped at download.
- Provenance for every file is in `modflow-suite/marshall-fire-corpus/SOURCES.csv`. **UNVERIFIED**
  whether the older list in `docs/reference` was updated or removed.
- The largest file is 1.53 GiB (the 2022-01-06 community meeting MP4, 1,639,766,991 bytes).

**Media and upload (done 2026-12-02, carried)**

- Both datasets are private. The documents dataset is verified private (anonymous read 403).
- The recordings upload was **in progress** when this was written. No variable is tagged yet. The
  upload must finish before Phase 4.
- YouTube and Drive recordings were downloaded locally with yt-dlp, with the user's approval. The
  platform does not run yt-dlp.
- **Licence.** Working copies are private, licence "other (not open)". The source catalog's CC-BY covers
  only its metadata. The 18 added recordings are Boulder County's. **The licence of the published
  transcripts is OPEN.** It blocks publication (Open question 13).

### Phase 0 — spike (new, before any adapter work)

Purpose: measure what the design depends on. External run: **needs the user's approval.**

- **Files (four).** The first brief said "3 files" but listed four. This draft uses four. **[ASSUMPTION —
  confirm four.]**
  1. one ordinary recording (a short meeting, m4a or MP4);
  2. the July 20 2022 Planning Commission m4a, 3 h 04 m (the long case);
  3. a deliberately corrupt file (made locally: a truncated copy of file 1, Proposed);
  4. a silent file (made locally with `ffmpeg`, Proposed).
- **Run.** The new app (Phase 1 build) run by hand as a plain Tapis job on `ls6` `gpu-a100-small`, with the
  four files as one folder input (or a tar or list file, see below).
- **Measure:**
  - speed, in audio minutes per wall-clock minute;
  - GPU memory on the 3 h file;
  - the `gpu-a100-small` maximum walltime (`sinfo` or TACC docs; **UNVERIFIED** today);
  - whether Tapis accepts a folder as a file input. If not, the fallback is one tar of the folder, or a
    list file naming the files;
  - what Tapis archives from a timed-out job and from a failed job (`archiveOnAppError`, `app_piece.py:91`);
  - the token `exp` lifetime (the code reads `exp` from the JWT, `run_tokens.py:178`, carried; the
    lifetime is not set in code);
  - the CKAN download time for **one 1.5 GiB private file** from the catalog host, with the runner's
    token. This is the gather rate (see Phase 2). Today's upload rate from a laptop (about 1.7 MB/s) is
    **not** the gather rate.
- **Decide from the results** (see Decision A, Proposed):
  - `maxMinutes` = total audio minutes / measured speed × margin (Proposed margin 1.5).
  - If that fits the walltime, v1 is one job.
  - If not, v1 uses a fixed number of batches.

#### Phase 0 results (2026-12-02)

Run 1, job `2ff31d31-f9ba-4b9b-a53a-33f259aff76b-007` (app 0.2.0, image `sha-63c68c4`), failed on all
four files in seconds. The transcriber crashed on import; only the last stderr line was kept (`(X86_V2).`,
which is the tail of NumPy's CPU baseline error). **Cause:** the image pinned only `insanely-fast-whisper`,
so the Dec 2026 build resolved numpy 2.5.5, torch 2.15.0 and transformers 5.25.1, where the last working
image (Sept 2025) had numpy 2.3.3, torch 2.8.0 and transformers 4.56.2. **Fix (app 0.2.1, `sha-e72b176`):**
all 113 Python packages are pinned to the 2025-09-20 resolution, and a failure now keeps the last stderr
lines in `report.json` and prints them to the job log. The tag pin (not a digest) is a deviation; see
Decisions.

Run 2, job `cd64a965-4434-440c-be0f-bdd7146f8639-007` (app 0.2.1), `FINISHED`. Queue 9 min; running 24 min
(about 5 min of that is converting the image to SIF); transcription 16.8 min for 3 h 43 min of audio.

| Recording | Audio | Took | Words | Words/min | Repeat ratio | Status |
|---|---|---|---|---|---|---|
| 2022-01-01 briefing | 18 m 14 s | 176 s | 2,776 | 152 | 0.020 | ok |
| 2022-07-20 Planning Commission | 3 h 03 m 48 s | 797 s | 25,814 | 140 | 0.034 | ok |
| truncated copy (corrupt) | 300 KB of a 20 min file | 15 s | 2 | 0.1 | 0 | empty |
| 5 min silence | 5 m | 16 s | 10 | 2 | 0.667 | empty |

- **Speed:** 13.8x real time on the 3 h file, 6.2x on the 18 min file. Each recording starts a new
  transcriber process, which reloads the model (roughly 60-90 s per file, estimated from the short files).
- **Folder input:** VERIFIED. A `tapis://ls6/<dir>` folder works as a file input; no tar or list file is
  needed. Open question 8 is closed.
- **Corrupt file:** ffmpeg decodes what is there and Whisper hallucinates `" Thank you."`. It ends up
  `empty` (excluded), not `failed`. Acceptable: it does not reach `transcripts/`.
- **Silence:** Whisper hallucinates `" Thank you."` five times. Caught by the 50-word rule. Its repeat ratio
  (0.667) would also trip 0.6.
- **Accuracy:** the 2022-01-01 briefing differs from YouTube's captions for the same video by 10.9% of words
  (word edit distance, case and punctuation removed). YouTube's captions are not a ground truth, so this is
  an upper-bound proxy, well under the 25% gate. Visible errors are place and number names
  ("Mooseville" for Louisville, "6,000, 25 acres" for 6,025).
- **Repeat-ratio threshold:** real transcripts score 0.02-0.03. Proposed: lower the threshold from 0.6 to
  **0.3**, still ten times the measured values.
- **Not measured in this run:** peak GPU memory (not logged; no OOM at batch size 8), the
  `gpu-a100-small` maximum walltime by `sinfo` (TACC's documented limit is 48 h, UNVERIFIED here), what
  Tapis archives from a timed-out job, the token lifetime (the JWT carries no `iat`), and the CKAN download
  rate for a 1.5 GiB file. These move to the first Phase 2 test.

**Decision A outcome: one job.** 61 h of audio at about 14x is about 4.4 h, plus about 1.3 h of model
reloads (63 files × 75 s), about 5.7 h. × 1.5 margin = about 8.6 h, inside the 48 h walltime and the 48 h
cap. v1 runs the whole corpus as one job with `maxMinutes` 720 and `time_budget_min` 660; skip-existing
and the `previous` input cover a resume if it is cut short.

### Phase 1 — the Whisper app, new version

Work in the `whipser-container` repo, as a new app version. The current `0.1.5` stays registered so
nothing that uses it breaks. It is **not** a fallback: `0.1.5` carries the token.

- **Input.** A folder of media files (the gather output), or a tar or list file if Phase 0 says so.
  Accepted extensions (Proposed): `mp4`, `m4a`, `mp3`, `wav`. All decoded by `ffmpeg`.
- **Per file.** `ffmpeg` extracts 16 kHz mono audio. Then `insanely-fast-whisper` transcribes it. The
  app writes **one** transcript, `<original name>.json`, in the tool's shape (`text`, `chunks[]` with
  timestamps). **Each transcript is written atomically** (write to a temp name, then rename). **If a
  transcript already exists, the app skips that file.** (Proposed; see Decision A.)
- **Per-file errors.** A file that fails is recorded in `report.json` with a status. The run goes on with
  the other files. (Proposed.)
- **Why one JSON per recording (verified in library, carried).** A `.txt` beside it would be read as a
  second document and double every count. A recording whose top-level `text` is 100 characters or fewer
  falls back to `chunks[].text`, which is still read. The test plan checks this.
- **Output (Proposed, new).**
  - A **declared directory output** (`transcripts`) holds only the transcript `.json` files. The adapter
    returns it as a `tapis://` folder (see Phase 2, directory output).
  - `report.json` is a **separate declared file output.** Ingest must not read it as a document.
  - A plain `.txt` copy, if wanted for people, is a separate output, not in the folder ingest reads.
- **Quality report (Proposed).** `report.json` has one row per input file:
  - `file`, `status` (`ok`, `failed`, `empty`, `suspect`), `error` (if any);
  - `audio_seconds`, `word_count`, `words_per_minute`;
  - `repeated_ngram_ratio` (share of repeated 3-grams; a high value suggests a hallucination loop).
  - **Thresholds (Proposed; to be set from the Phase 0 and quality-gate data):**
    - `empty`: fewer than N words. Proposed N = 50.
    - `suspect`: repeated-n-gram ratio above a Proposed value, UNVERIFIED until measured.
  - `failed`, `empty` and `suspect` files are **not put in the transcript folder.** They are named in
    `report.json`.
- **Diarization is optional and off by default (Proposed).** `min_speakers` becomes optional. With it off,
  no Hugging Face token is needed, and no speaker labels are produced.
  - **Why labels are off in v1 (verified in library, carried):** `extract_json_text` reads the top-level
    `text` first, so `speakers[]` is never reached when `text` is present. Ingest drops the labels.
  - Labels are anonymous per recording (`SPEAKER_00`). "Officials vs residents" needs someone to name them.
  - Turning them on later means transcribing again (GPU time only).
  - **Awaiting the user's answer** (Open question 4).
- **Job hardening (Proposed, security reviewer items 4 and 6).**
  - `includeLaunchFiles` set to **false** in the new version.
  - **No token** in `parameterSet`, in env, or in args. The Hugging Face token is not used in v1.
  - The app **refuses** `TAPIS_TOKEN` or any token-like key in `env_keys`, with a test. (The adapter-side
    gap is in Phase 2.)
  - `ffmpeg` runs with a time limit and a memory limit per file.
  - The container runs as a **non-root** user.
  - A suffix allow-list, if a format filter is ever added.
- **Image pinning.** See Decision B (Proposed): pin by digest in a team-controlled registry.
- **Job length (Proposed rule, decided after Phase 0).**
  - Workload: about 61 hours, about 3,650 audio minutes.
  - `maxMinutes` = total audio minutes / measured speed × margin. Illustration only, not a measurement:
    at a speed of 10, 3,650 minutes take 365 minutes, and with margin 1.5 about 548 minutes. The current
    60 minutes is far too small.
  - Check that `maxMinutes` fits the `gpu-a100-small` maximum walltime (UNVERIFIED until Phase 0).
  - If it does not fit: see Decision A (batches, or resume).
- **Queue.** One GPU job per run (or per batch), so one queue wait each. Waits of up to 18 hours (user
  report) mean a run can take most of a day to start.
- **Allocation.** Who pays for the GPU time: Open question 11 (blocking).

### Phase 2 — the adapter

Changes in `svo-adapter-service` (code the adapter already has). Each item is Proposed.

**2a. Token renewal for app steps (required for Phase 4; no off switch for Phase 4).**

- Today the app piece does not renew (`app_piece.py:55-58`, verified).
- **Design (architect).** Add `TOKEN_URL` and the fetch credential (`TOKEN_FETCH_TOKEN`,
  `TOKEN_FETCH_EXPIRES`) as inputs of the app piece's **function task**, the same way `TAPIS_TOKEN` is
  added (`tapis.py:868-869`).
  - **Not** as job env. They must not reach the Tapis job. `_INPUT_SECRET_PARAMS` (`tapis.py:1078-1080`)
    already lists them, so the env binding guard refuses them (`tapis.py:863`). Keep them out of
    `env_keys`.
- **Retry on 401.** In `app_piece.py` `_TEMPLATE`, on 401 fetch a live token from `TOKEN_URL` and retry
  **once**, mirroring `tapis.py:418-473`. 403 still ends the piece (as `tapis.py:470-474` says).
- **One shared fetch snippet.** Extract the fetch code (`tapis.py:418-454`) into one string used by both
  the model stage and the app piece. **Do not** reuse `_model_execution_code` (`tapis.py:262`): it is the
  model stage and carries model-only logic.
- **Check the `_INPUT_SECRET_PARAMS` guard** (`tapis.py:863`, `887`) still refuses the new inputs in env
  and as file inputs (test).
- **Fail closed.** A long app step (one that waits on a queue) needs the keeper. If the keeper is not
  configured (`config.py:107-116`), the plan refuses the step with a clear error (Proposed: at plan time,
  and again at runtime if `TOKEN_URL` is missing).
- **Security limits (Proposed).**
  - Renew only for **approved app steps** (the `_step_untrusted` rule, `main.py:4234-4247`).
  - Cap the total lifetime: the keeper's 72 h hard stop (`config.py:125`), and the renewal cap of 12
    (`config.py:127`).
  - **Refuse renewal after cancel or finish.** **UNVERIFIED** whether the keeper does this today; check
    before Phase 4.
  - **Audit every renewal.** The failure event exists (`poller.py:613`, verified). A successful renewal
    event was **not** confirmed in this pass (UNVERIFIED).
- **Time limit.** The function task's `max_exec_time` is `model_task_max_exec_seconds` (`tapis.py:926`,
  verified; 48 h, `config.py:133`). The queue wait plus the run must fit inside it. With a 548-minute job
  and up to 18 h wait, the total is about 27 h, which fits. Re-check after Phase 0.

**2b. Directory-valued output (architect item 4; Proposed).**

- Today a folder cannot be a declared output (`app_piece.py:139` drops directories; `tapis.py:239`
  forbids `/`). With no declared file, the output is the whole archive (`app_piece.py:145-147`).
- **Proposed:** add a separate output field `directory` in the app piece's output spec (not a `dir:`
  prefix, so the glob grammar is not changed). The listing condition at `app_piece.py:132` is extended to
  run when any output declares a directory. Directory entries are matched for `directory` outputs only.
- The output becomes `tapis://<system>/<archive>/transcripts` (Proposed).
- **Test:** the ingest function piece lists a `tapis://` folder input (UNVERIFIED; required before
  Phase 3).
- `report.json` is a separate declared **file** output.
- New piece revision (pieces are immutable; a change is a new revision).

**2c. Per-input size limit (`max_bytes`) — new location (architect item 4; Proposed).**

- **Not** on `FlowCollectionIn` (`models.py:138-144`, kept `extra="forbid"`). **Not** in "input settings"
  (settings are per step, `flow_settings.py`).
- **Proposed:** the author declares a per-input limit map **on the flow row**, next to
  `thread_bindings.collections`.
- `_flow_collections` (`main.py:2705`) validates the map against a **new server cap setting** in
  `config.py` (value: Open question 9). It refuses at plan time if a value is above the cap, or if the
  input is not marked as a collection.
- The plan copies the value into the collection dict (`main.py:3305-3312`).
- The gather `Budget` (`gather_fetch.py:283-291`) is the runtime backstop.
- **Runner cannot set it.** Only the flow row sets it.
- **Approval and integrity (answered).** Verified: **no approval hash covers `thread_bindings`** today
  (see Current code). Proposed fix: write a sha256 of the flow row's plan-relevant fields (steps,
  `thread_bindings`, the limit map) into the plan and run record (the `_stable_hash` helper exists at
  `main.py:2062`, verified). This does not add an approval workflow. It makes a change visible. Flow rows
  are insert-only (carried, flows-as-models spec); **UNVERIFIED** in the database.

**2d. Gather robustness (skeptic R4; Proposed).**

- **Per-resource retry with backoff** for 429, 5xx and network errors (the classifier exists at
  `gather_fetch.py:59` and `:219`, verified; the retry loop does not, see Current code).
- **Resume of partial files** using HTTP `Range` (UNVERIFIED that the catalog honours it).
- **Raise `flow_collection_resource_seconds`** for this input only, through the same author limit map
  (Proposed). The 1800 s default (`config.py:76`) is too short for a 1.53 GiB file at a slow rate.
- **Measure** the 12.8 GiB download and one 1.5 GiB file in Phase 0. The gather limit is 6 h
  (`gather_piece.py:28`, verified). 12.8 GiB in 6 h needs about 0.6 MiB/s average. **Throughput is
  UNVERIFIED.**
- **Reuse** the gather output across retries of the same run where possible. Otherwise document the
  re-gather cost (Proposed).
- The gather copies the whole 12.8 GiB into run scratch. Disk use: see Privacy and data handling.

**2e. Gather binding (security item 2; Proposed).**

- The gathered resource list must be the runner's explicit selection from the thread's **bound dataset**.
  It must never be author-set URLs.
- **Today:** the plan request carries the list (`models.py:138-144`). Nothing ties it to the bound
  dataset (verified by reading the check). **Proposed:** the adapter resolves the list from the bound
  dataset's catalog package and refuses a list that differs.
- Show the user, before the run: dataset names, file count and total size.
- Optional per-flow allow-list of datasets or orgs (Proposed).

**2f. Private-data and abuse limits (Proposed).**

- A **server cap** on total bytes and file count per run (the cap value is Open question 9).
- A **per-user quota**, or an approval step above a threshold (threshold: user to set).
- **Estimated GPU cost** shown before the run.
- Each run's size and cost is logged.

**2g. Enabling and allow-list.**

- The `max_bytes` cap and the renewal path are behind settings. The renewal path has no off switch for
  Phase 4 (per the review). Settings name: UNVERIFIED (none chosen).

### Phase 3 — the catalog piece and the flows

- **Register the Whisper app in MINT** (user answer 2026-12-02: yes). Two registrations, both catalog
  writes that need approval:
  - an approved **app piece**, `transcribe-recordings`, so flows can use it as a step;
  - the **"Transcribe only" flow** (a model in MINT, per flows-as-models), so a user can pick it from a
    thread, with no analysis after it.
- **Who approves and in what scope (security item 15; Proposed).** The app piece is registered by an
  **admin path**. A user-scoped registration is **untrusted** under `_step_untrusted`
  (`main.py:4234-4247`, verified): it counts only for its owner. The approver, and the scope (dev, then
  production), are **Open question 15**.
- The piece's contracts:
  - input: a collection of audio or video files. Proposed standard variable name
    `recording_collection__audio` **[ASSUMPTION — confirm; no existing audio variable was found in the
    adapter code, and the catalog's standard variables were not checked (UNVERIFIED)]**;
  - outputs: `document_collection__text` (the transcript folder, a directory output, Phase 2b), and
    `report.json` (a file output).
- **Tagging the recordings.** After the audio variable is registered, the 63 recordings resources are
  tagged with it. **Proposed:** the main session does the tagging through CKAN, with the user's approval,
  on the `ckan-publisher` route.
- **Flows (new flow rows; insert-only, per flows-as-models):**
  1. **Transcribe only:** gather → transcribe. Its result is the transcript folder and `report.json`.
     **Depends on flows-as-models phase B working with an app-only flow (UNVERIFIED).**
  2. **Transcribe, then analyse:** gather → transcribe → ingest → the downstream steps of an existing flow.
     A flow cannot run another flow. **[ASSUMPTION — confirm: each analysis flow is one new flow row with
     the transcribe step in front.]** Duplicating an analysis graph in a new row is an **accepted cost**
     of insert-only flows.
- **The 32 PDFs (Option B for v1, Proposed).**
  - **Option A:** one flow takes two inputs (recordings to transcribe; documents straight to ingest). It
    needs a new flow shape. **Not in v1.** The reason is **not** that gather can't take two collections:
    the adapter supports several collections (`main.py:2748-2749`, `tapis.py:1287-1288`,
    `flow_graph.py:553-557`, all verified). **The blocker is the single-folder ingest input.** A wire
    carries one URI. Option A would need a merge step, or a two-input ingest.
  - **Option B (v1):** transcribe, then run an analysis flow on the transcripts. Run the analysis on the
    documents dataset separately. Combining results is left to the analyst.
  - **Quick path today:** the Narrative flow can run on the documents dataset alone. **UNVERIFIED** that
    it runs end to end on that dataset. Check it in a thread.
- **The transcript folder reaches ingest as a wire** from the app step's output to the ingest input.
  Flow wires can carry a named output (flows-as-models phase A, carried). **Not yet tested for an app
  output or a directory output.**

### Phase 4 — Marshall Fire end to end

- **Sequencing.** Phase 4 waits for: the recordings upload to finish; Phases 0-3 merged to dev with the
  user's go-ahead; the quality gate (below) passed.
- **Quality gate (skeptic R5/R6; Proposed).** Replaces the old "count == 63" and "meaning intact" checks.
  1. **Word error rate** against the local YouTube captions (`marshall-fire-corpus/recordings/captions/`,
     **UNVERIFIED** path) on **3-5 captioned recordings**. Proposed threshold: **WER below 25%**
     (UNVERIFIED as appropriate; to be confirmed by the user).
  2. **No unexplained failures.** Every failed, empty or suspect file is named in `report.json` with a
     reason.
  3. **Show the user a 3-5 file analysis** before the full 61 h run. The user approves before the full run.
- **Pass criteria (Proposed).**
  - Every input file has one row in `report.json`.
  - Each `ok` file has one transcript in the folder.
  - Each `failed`, `empty` or `suspect` file is named with a reason.
  - The WER gate passes on the captioned sample.
- Smoke run: two recordings first. Then the full 63 files, in one job or batches, as Decision A decides.
- Run the Dictionary or Narrative flow on the transcripts from a thread.
- **Publish gate (security item 10; Proposed).** Before **any** public transcript publish:
  - a **human review** of a sample of transcripts;
  - a **PII scan**: names, addresses, health and insurance details, and minors;
  - **licence and publisher terms** resolved **in writing**;
  - **publish private first**;
  - **one dataset per approved batch**;
  - publication is **blocked while the licence is open**;
  - note: deletion is not a real rollback once a public copy has been crawled.
- Publish as a companion CKAN dataset **only with explicit approval** (`ckan-publisher`). The output
  publish path exists (`2026-11-05-output-publish-etl.md`, carried). Its behaviour for a folder of text
  is **UNVERIFIED**.

### Phase 5 — production

Separate go-ahead. Pieces and flows are registered on production only after the dev run is checked.

### Privacy and data handling (security item 5; Proposed)

- **Where run scratch lives:** run staging on the runner's storage (`gather_piece.py:6`, carried). The
  owner of the scratch is the run's runner. **[ASSUMPTION — confirm.]**
- **Retention and deletion:** delete the gathered media and the Tapis job archive after the run is
  checked, unless the user keeps them. Retention period: user to set (Open question 16).
- **Recordings from private datasets are not archived to a shared system.**
- **Outputs are private by default.** Transcripts are private until the publish gate passes.
- **Analyst access:** read-only member role in the org; non-members get 403 at gather (see User need).

### Dataset readiness (separate from the code, off the critical path)

The link-only dataset `marshall-fire-recovery-meetings-and-videos-corpus` is no longer on the critical
path. Its metadata problems, reported by the user on 2026-12-02 (**UNVERIFIED** here), become a follow-up:

- the spatial extent is a MultiPoint;
- the notes refer to 74 records, and to CSV, JSON and GeoJSON resources that do not exist (65 exist);
- no resource is tagged `document_collection__text`.

Fixing these is a CKAN write. It needs `ckan-publisher` and explicit approval. It is not a prerequisite for
Phases 0-3.

### Not in v1

- A platform-side download. The platform never runs yt-dlp and never contacts Granicus, YouTube or Drive.
- HTML pages as such. They were resolved by hand: saved as PDFs, and the linked videos and documents were
  collected.
- Fan-out (one job per file). Flows have no fan-out. Batches as a list of files per job are a separate
  option (Decision A).
- Diarization with the Hugging Face token. Needs a secret path for app pieces, which does not exist
  (verified). A separate spec.
- A format filter (optional; not needed while each dataset holds one kind of file).

## Files likely affected

| Where | Files | Why |
|---|---|---|
| `sites-and-stories/whipser-container` (new app version) | `app.json`, `run.sh`, `Dockerfile`, a new transcribe script, `README` | folder input, ffmpeg extraction, one JSON per recording, atomic writes and skip-existing, `report.json`, directory output, optional diarization, non-root, `includeLaunchFiles` false, Step 0 token removal |
| `monorepo/svo-adapter-service` | `app/app_piece.py` | token renewal on 401 (one retry), directory output, listing condition (line 132), inputs for fetch |
| `monorepo/svo-adapter-service` | `app/tapis.py` | shared fetch snippet extracted from 418-454, app-piece inputs (line 868-869), `_INPUT_SECRET_PARAMS` guard (863, 887), `tapis_token` exception (863), directory output spec, gather spec (956-988), `max_exec_time` (926) |
| `monorepo/svo-adapter-service` | `app/main.py` | `_flow_collections` (2705) limit map and cap check, plan collection dict (3305-3312), flow-row hash (2062 helper), renewal gate (4234-4247) |
| `monorepo/svo-adapter-service` | `app/config.py` | new server cap for `max_bytes`, per-input resource seconds, renewal settings (if any) |
| `monorepo/svo-adapter-service` | `app/gather_fetch.py`, `app/gather_piece.py` | retry loop (59, 219 classifier exists), resume by Range, per-input time limit, catalog-host token check (not re-read) |
| `monorepo/svo-adapter-service` | `app/models.py` | **no change to `FlowCollectionIn`** (stays `extra="forbid"`) |
| `monorepo/svo-adapter-service` | `tests/test_flow_routes.py`, `tests/test_flow_graph.py`, `tests/test_app_piece.py`, `tests/test_gather.py`, `tests/test_run_token_keeper.py` | tests beside each change |
| `monorepo/svo-adapter-service` | `docs/api.md` | the limit map, app steps and their token, directory outputs |
| `monorepo/model-catalog-api` / `graphql_engine` | catalog rows only (the piece, contracts, flows). No schema change expected. **[ASSUMPTION — confirm.]** | registration |
| `Semantic-Sensemaking` | none expected. Ingest's handling of a `tapis://` folder and of a non-transcript `.json` is **UNVERIFIED** | ingest |
| `monorepo/ui-react` | the thread's dataset step (choose the recordings collection, show names, count and size). **UNVERIFIED** whether any change is needed | runner choice |
| `DSO-Architecture` | adapter page, whisper service page, a user page | docs |

## API/schema changes

- **Flow row (new field, Proposed).** A per-input limit map next to `thread_bindings.collections`. Set by
  the author only. Bounded by the new server cap. Refused at plan time if above the cap. Not in
  `FlowCollectionIn`.
- **Collection (adapter).** No change to `FlowCollectionIn` (`models.py:138-144`).
- **Plan and run record (Proposed).** A sha256 of the flow row's plan-relevant fields.
- **App piece output spec (Proposed).** A `directory` output kind, in addition to `file`.
- **App piece function task inputs (Proposed).** `TOKEN_URL`, `TOKEN_FETCH_TOKEN`, `TOKEN_FETCH_EXPIRES`.
  Function-task inputs only, never job env.
- **Gather (Proposed).** Retry and Range resume. A per-input resource time limit.
- **Catalog.** One app piece row (`transcribe-recordings`), its contracts, and new flow rows. Flow tables
  unchanged.
- **Standard variables.** Possibly one new audio variable. **[ASSUMPTION — confirm.]**
- **Whisper app.** A new app version: `min_speakers` optional; no token in default mode; `transcripts`
  directory output; `report.json` file output; `includeLaunchFiles` false.
- **Public route.** No change to the public route for app steps (carried).

## Data flow

```
CKAN dataset marshall-fire-recovery-corpus-recordings (63 media files, private)
   │
   │ https links; only the catalog host gets the runner's token (config.py:77-80)
   │ plan: resources bound to the thread's dataset (Proposed, Phase 2e)
   │       per-input limit from the flow row, under the server cap (Proposed, Phase 2c)
   ▼
gather task (function, 6 h limit) ──▶ <staging>/inputs/gather-1/   (all 63, retry and resume, Proposed)
   │
   ▼
transcribe-recordings (app piece: submit, wait, one 401 renewal, read archive)
   │            ──▶ Tapis job on ls6 gpu-a100-small (no token in job env)
   │            ffmpeg (mp4, m4a, mp3, wav) → 16 kHz mono → insanely-fast-whisper
   │            atomic write; skip files whose transcript exists
   ▼
job archive:
   transcripts/      <name>.json, one per ok recording        (directory output, Proposed)
   report.json       one row per input file                   (file output, Proposed)
   │
   ▼
ingest (Semantic-Sensemaking) reads transcripts/ only ──▶ Dictionary / Narrative / Formulation
   │   (ingest of a tapis:// folder: UNVERIFIED)
   ▼
results in the thread; report.json shown to the user; optional companion CKAN dataset (approved write only,
publish gate)

Separate run (Option B for v1):
marshall-fire-recovery-corpus-documents (32 PDFs, document_collection__text) ──▶ Narrative flow
```

## Risks and tradeoffs

- **A committed secret is in a public repo (verified, carried).** Step 0 comes first. Until the token is
  revoked, anyone with the repo can use it. Revocation does not un-leak it for anyone who already cloned.
  This is the most urgent item. The `--hf-token` argument also shows in the process listing
  (`run.sh:32`, carried). The `0.1.5` app carries the token as an argument default (**UNVERIFIED** here).
- **App steps do not renew their token (verified 2026-12-02).** Phase 2a fixes it, and it is required
  for Phase 4. A long queue wait is a real failure until then.
- **Adapter gap: `tapis_token` in env (verified in code, `tapis.py:863`).** The env-binding guard exempts
  `tapis_token`. Whether that reaches a job's environment is **UNVERIFIED**. Fix in Phase 1 (app refuses
  token-like env keys) and Phase 2 (adapter refuses the binding). Test both.
- **Job length versus walltime.** The 61-hour workload may not fit the `gpu-a100-small` maximum walltime
  (**UNVERIFIED**). Phase 0 decides. The 48 h function-task ceiling (`config.py:133`) also bounds
  queue wait plus runtime.
- **Skip-existing does not give resume by itself (architect, verified in code).** A new job has a new,
  empty archive. The skip only helps if the prior transcripts are passed in as input. Resume after a
  failed job also needs the piece to read the archive on FAILED, which it does not do today
  (`app_piece.py:121-122`). See Decision A.
- **Queue waits (user report, 20 min to 18 h).** One job per run means a long wait before any result.
- **Size and gather limits.** The 12.8 GiB collection is above the 5 GiB default (`config.py:69`). The 6 h
  and 1800 s per-file limits must hold for the CKAN download. Throughput is **UNVERIFIED** and is measured
  in Phase 0. No retry loop exists yet (`gather_fetch.py`).
- **No approval covers the flow row (verified, `main.py:2613`).** A changed `thread_bindings` or limit map
  is not caught today. Proposed fix: a sha256 in the plan record (Phase 2c). It makes a change visible; it
  does not block one.
- **Image tag (see Decision B).** A pinned tag was pruned once (exit 127, carried). A moving tag lets an
  approved piece change behaviour without review. Both risks are real.
- **One bad file can fail a job.** The per-file report (Phase 1) addresses this. **Not built.**
- **Hallucinated transcripts.** Whisper can loop and invent text. The `suspect` status and the WER gate
  address this. Thresholds are Proposed.
- **Speaker labels are not used (verified in library, carried).** Off in v1 (Proposed).
- **Publisher terms.** The working copies are private, with licence "other (not open)". The 18 added
  recordings are Boulder County's. The YouTube and Drive recordings were downloaded locally, under their
  terms. **The transcripts' licence is OPEN.** Publication waits for it.
- **Private CKAN access for other users (Open question 12).** A non-member's run fails at gather (403).
- **Allocation cost (Open question 11).** About 61 hours of A100 time per full run.
- **Personal data in transcripts.** Meetings name residents, officials and sometimes minors. Health and
  insurance details can come up. Mitigated by private-by-default, the publish gate and the PII scan.
- **Generality.** Untested. The first test is the Marshall Fire corpus.

## Alternatives considered

- **A one-off script outside DYNAMO.** Rejected by the user on 2026-12-02: "ideally our system should be set
  up for it".
- **The platform downloads the recordings (yt-dlp, or direct requests to Granicus, YouTube or Drive).**
  Rejected for v1. The Granicus links refuse scripts (verified, 403). The user downloads locally, with
  approval, and uploads to CKAN.
- **Transcribe with a function piece** (no GPU queue). Apps are for heavy work (user memory,
  `etl-piece-function-vs-tapis-job`). Whether a function task can use a GPU is **UNVERIFIED**.
- **One job per file, submitted by a loop in the thread.** Each file waits in the queue on its own, and
  flows have no fan-out. Rejected for v1.
- **Keep the transcription app as a model configuration** (the model stage, with full token renewal and the
  keeper). Rejected: the model stage runs one model, not a flow with a downstream analysis step. It also
  would not give the wire from transcripts to ingest. (The model stage's renewal code is the basis for
  Phase 2a, not the path itself.)
- **A `.txt` + `.json` pair per recording.** Rejected: ingest would read the `.txt` as a second document.
- **Two collection inputs in one flow (PDFs and recordings together).** Option A (Phase 3). Not in v1, because
  of the single-folder ingest input.
- **Put `max_bytes` on `FlowCollectionIn`.** Rejected (architect): the model keeps `extra="forbid"` and the
  value would come from the request, so the runner could set it.
- **Put `max_bytes` in input settings.** Rejected (architect): settings are per step, not per input.
- **Pin a moving image tag such as `:main`.** Architect and skeptic favour it. Security rejects it on supply
  chain grounds. See Decision B for the proposed middle path.
- **A hosted transcription API.** Not assessed in depth. It would send recordings out of the platform, and
  that needs its own approval.
- **Diarization now, with the token passed as a secret to the app.** Not possible in v1 (verified: app
  steps cannot get secrets).
- **Batches by default (skeptic) versus one job (architect).** See Decision A.

## Test plan

- **Step 0 (token).** The repo no longer contains the token, and `run.sh` no longer echoes it or passes it
  as an argument. The old token is revoked (Hugging Face confirms). The usage log check is recorded. The
  `0.1.5` app is patched or deleted. The ls6 archives are swept. The history is scrubbed and secret-scanned.
  The user confirms each step.
- **Step 0 (corpus check).**
  - the 63 files total 12.8 GiB, and each file's size matches the local copy;
  - the upload is complete (no file still pending);
  - the 32 PDFs are in the documents dataset, each tagged `document_collection__text`;
  - anonymous reads of both datasets return 403.
- **Phase 0 (spike).** The measures listed in Phase 0. Results written into this spec.
- **Phase 1 (app, local).**
  - local or dev run on one short MP3, one MP4 and one m4a (CPU or a small GPU, if available);
  - a silent file and a corrupt file: each gets a `report.json` row, and neither goes in `transcripts/`;
  - a recording whose top-level `text` is 100 characters or fewer is still read through `chunks[].text`;
  - a re-run skips files whose transcript exists;
  - the app refuses `TAPIS_TOKEN` and token-like keys in `env_keys` (with a test);
  - the container runs as non-root; `includeLaunchFiles` is false.
  - (Live run on `gpu-a100-small` needs approval; it is the Phase 0 run.)
- **Phase 2 (adapter).**
  - `max_bytes` map: accepted within the cap; refused above the cap; refused when the input is not a
    collection; the runner cannot set it (tests);
  - **token renewal**: a stand-in Tapis returns 401 after a long wait, the piece fetches from a stand-in
    `TOKEN_URL`, retries once, and completes; a second 401 ends the piece; a 403 ends it at once;
  - renewal refused when the keeper is not configured (clear error at plan time);
  - `TOKEN_URL` and the fetch credential are not in job env (test);
  - the directory output lists a `transcripts/` folder and returns a `tapis://` URI (test);
  - gather: 429 and 5xx retried with backoff; partial file resumed (if the catalog supports Range);
  - the 6 h gather limit and the per-input resource limit are checked against the 12.8 GiB download and
    the 1.5 GiB file;
  - a failed submit is not retried (existing behaviour, kept);
  - a list that differs from the bound dataset is refused (Phase 2e).
- **Phase 3.** The catalog piece registers (admin path). A flow with a wrong contract is refused. The
  transcribe wire carries the folder to ingest. Ingest reads `transcripts/` and not `report.json`. The
  recordings are tagged with the audio variable (with approval).
- **Phase 4 (live, dev).**
  - the two-recording smoke run, then the 3-5 file quality sample, then the full 63 files, as approved;
  - **pass criteria** (see the quality gate in Phase 4);
  - a hand check of 5 recordings, one per source type: a Granicus MP4, a catalog YouTube recording, a Drive
    recording, an added Boulder County YouTube meeting, and a long meeting of about 3 hours. Each is compared
    with its YouTube captions where they exist (captions path UNVERIFIED);
  - the downstream flow's report is produced.
- **Generality.** A second audio dataset, not Marshall Fire, with no code change. **[ASSUMPTION — a test
  dataset is needed; none is named yet.]**
- **Existing tests stay green** (adapter `tests/`, the Semantic-Sensemaking suite).

## Documentation plan

- `svo-adapter-service/docs/api.md`: the limit map, app steps and their token, directory outputs.
- `ui-react/docs/build-a-flow.md` and `run-a-flow.md`: choosing recordings, the queue wait, the size limit,
  the access rule (member role), and what a 403 at gather means.
- DSO-Architecture: the adapter page, the whisper app's service page, and a user page for transcription,
  committed and pushed from `DSO-Architecture/` after the code is merged.
- The whisper app's `README`: inputs, outputs (`transcripts/`, `report.json`), the quality report, the
  optional diarization, and the token rule.
- The publish gate, written as a user page (what must be true before a transcript is public).

## Rollout/rollback plan

- Each phase is one draft PR with a checklist, merged once (user rule, 2026-11-19). Phases merge to
  `develop` only on the user's go-ahead. Merging to `develop` auto-deploys dev.
- **0 (Step 0).** Token revocation and history scrub. Rollback is not applicable: a revoked token cannot be
  restored. Revocation limits future use only.
- **0 (Phase 0 spike).** External run: needs approval. No rollback needed; it writes to the user's ls6
  scratch only. Cleanup of that scratch: approval.
- **1 (app).** A new app version. `0.1.5` stays registered for history only (it carries the token, so it is
  not a fallback). Rollback: point the piece at the previous approved app version (not `0.1.5`).
- **2 (adapter).** Additive: the flow-row map, the directory output, renewal, retry and resume. Renewal has no
  off switch for Phase 4 (review decision). Rollback: revert the PR. The flow-row map is inert without a
  flow row that sets it.
- **3 (catalog).** The piece and flows are new rows. Pieces are immutable: a change is a new revision. Flows
  are insert-only: a change is a new flow row. Rollback: repoint the flow, or delete the new flow (users can
  run the old one).
- **4 (live).** The companion CKAN dataset is an external write. It needs approval and a dry run. Rollback:
  delete the dataset, with approval. Publication is blocked until the publish gate passes.
- **5 (production).** Needs its own go-ahead.

## Open questions

### Blocking before Approved

Decided by the user on 2026-12-02 ("go with your recommendations"); see User feedback. What still blocks:

1. **Step 0 complete**, in the order listed (revocation, usage logs, `0.1.5` app, ls6 archives, history scrub,
   forks and PRs, cache purge, secret scan). The user owns the token; revocation not yet confirmed.
2. **Phase 0 spike results** (speed, GPU memory, walltime, folder input, archive on timeout or failure, token
   `exp`, 1.5 GiB CKAN download). Four files approved in principle; the run itself still needs a go-ahead once
   Step 0 is done and the new app version exists.
3. **Decision A** (one job or batches): the rule is decided; the outcome is recorded after Phase 0.

Resolved 2026-12-02 (user accepted the recommendations): Decision B (digest pinning), token renewal design
with fail-closed, directory output with the ingest folder test, `max_bytes` on the flow row with the flow-row
hash, server cap and run limits, allocation, analyst access, registration approver, speaker labels, quality
thresholds, four-file spike, scratch retention.

### Blocking before publication (not before Approved)

- **Transcript licence** (Open question 13). Blocks any public publish.
- **Publish gate** (Phase 4): human review, PII scan, licence in writing, private first.

### Other open questions

4. **Speaker labels:** off for v1 (Proposed; awaiting the user)? If yes, diarization later needs the app-secret
   work (a separate spec).
5. **Job length and split rule.** Decided after Phase 0 (Decision A).
6. **Gather robustness target.** Is one 1.5 GiB CKAN file under 1800 s at the measured rate? Decided by Phase 0.
7. **One job for the whole folder, or batches?** See Decision A.
8. **Is a folder accepted as a Tapis file input?** UNVERIFIED. If not: one tar, or a list file. Tested in Phase 0.
9. **Server cap for `max_bytes`** (see blocking item 8). Not chosen.
10. **Which other audio dataset tests generality?** None named.
11. ~~**Allocation.**~~ Resolved: chosen per run in DYNAMO (`ALLOCATION` -> `-A`, `app_piece.py:94-95`).
12. **Analyst access.** See blocking item 10.
13. **Transcript licence.** See publication blockers.
14. **PDFs with the transcripts:** one flow with two inputs (Option A), or separate runs (Option B)? Proposed: Option B.
15. **Who may register the app piece, and in which scope?** Admin path; dev first, then production.
16. **Retention period** for gathered media and job archives. User to set.
17. **Keeper check.** Does the keeper refuse renewal after cancel or finish? And is a successful renewal logged?
    (UNVERIFIED.)

## Decisions

Dated. A decision marked "Proposed" is not yet confirmed by the user.

- 2026-12-02 (user): Transcription is a reusable DYNAMO flow step, not a one-off script.
- 2026-12-02 (user): The step is general: any audio or video collection, any downstream flow.
- 2026-12-02 (user): The Marshall Fire dataset is the first target, not the only one.
- 2026-12-02 (user): The user owns the committed Hugging Face token and revokes or rotates it.
- 2026-12-02 (user, scrub owner **[ASSUMPTION — confirm]**): the user also scrubs the whisper repo history.
- 2026-12-02 (Proposed): Step 0 comes first and is a prerequisite for every other phase. The order is in
  Step 0.
- 2026-12-02 (user): Register the Whisper app in MINT, as an app piece and as the Transcribe-only flow.
- 2026-12-02 (verified): All 32 Granicus URLs return HTTP 403 to scripts. The user downloaded in a browser.
- 2026-12-02 (user): YouTube and Drive are in v1. Downloaded LOCALLY with yt-dlp, with the user's approval.
- 2026-12-02 (user): Transcripts are published in `socio-sensing-disaster-recovery`. The user has edit rights.
- 2026-12-02 (user, "lets start with what we have"): media collected by hand into `modflow-suite/marshall-fire-corpus/`
  and uploaded to two private CKAN datasets. The first target reads these, not the link-only dataset.
- 2026-12-02 (recorded): 63 recordings (32 MP4 and 31 m4a), about 61 hours, 12.8 GiB. 32 PDFs.
- 2026-12-02 (recorded, open): the licence of the published transcripts. It is OPEN.
- 2026-12-02 (Proposed, awaiting user): Speaker labels off in v1.
- 2026-12-02 (Proposed): One JSON transcript per recording, in a `transcripts/` directory output. `report.json`
  is a separate file output.
- 2026-12-02 (Proposed): Apps, not function pieces, for the transcription (heavy work).
- 2026-12-02 (Proposed): A new app version. `0.1.5` stays registered for history only.
- 2026-12-02 (Proposed): The format filter is not in v1.
- 2026-12-02 (Proposed): The PDFs are analysed in separate runs in v1 (Option B). Pending the user.
- 2026-12-02 (Proposed): Phase 0 spike before any adapter work.
- 2026-12-02 (Proposed): Analyst access requires the member role (read-only) in the org.
- 2026-12-02 (Proposed): Publication requires the publish gate and an open-licence answer.
- 2026-12-02 (recorded): HTML pages were resolved by hand.
- Standing (carried): user uploads go through CKAN, and temporary data stays in run scratch; one draft PR per
  phase, merged once; no merge to `mint develop` without the user's go-ahead.

### Review outcome (2026-12-02)

Three reviewers (architect, skeptic, security) each returned REVISE. This subsection records their
synthesis. Every new choice in it is **Proposed** until the user confirms it.

**Agreement (all three, or the reviewers' shared points):**

- Phase 0 spike before any adapter work (Proposed).
- Token renewal for app steps is required for Phase 4, with no off switch (Proposed).
- A directory-valued output, so ingest reads only transcripts; `report.json` is separate (Proposed).
- `max_bytes` is not on `FlowCollectionIn`; it is a per-input map on the flow row with a server cap (Proposed).
- Gather robustness: retry, resume, a longer limit for this input, and a measured 1.5 GiB download (Proposed).
- A quality gate: a per-file report, exclusion of failed, empty and suspect files, and a WER check (Proposed).
- Step 0 expanded (Proposed). Job hardening and gather binding (Proposed).
- The publish gate, private-data handling, abuse limits and audit (Proposed).
- PDFs: Option B stays for v1. The reason is corrected: the blocker is the single-folder ingest input, not
  gather (Proposed).
- Allocation and analyst access move to the blocking list.

**Disagreement A: one job or batches.**

- *Architect.* One job, with `maxMinutes` from the measurement, is the least machinery. Batches need N steps
  in the flow graph. Resume needs the failure path to expose the archive, which the app piece does not do on
  FAILED (`app_piece.py:121-122`).
- *Skeptic.* Batches should be the default, because one failure loses up to 61 hours of work.
- **Proposed resolution.** The app always writes each transcript atomically and skips files whose transcript
  already exists (cheap, in the app). Phase 0 measures speed and walltime. **If 61 h / speed × 1.5 fits the
  queue's maximum walltime, v1 is one job.** If it does not, v1 uses a fixed number of batch steps, over file
  lists in the flow row. The decision is recorded after Phase 0. Note: skip-existing only helps resume if
  prior transcripts are passed in, and resume after failure needs `app_piece.py` to read the archive on
  FAILED (a code change, Proposed).

**Disagreement B: image tag policy.**

- *Architect and skeptic.* Pin a moving tag such as `:main`. A pinned `sha-` tag was pruned once (exit 127).
- *Security.* Pin by digest, and put the digest and app version in the approval hash. A moving tag lets an
  approved piece change behaviour (supply chain).
- **Proposed resolution.** Pin by digest in a team-controlled registry. Exempt pinned and approved digests
  from pruning (a retention rule). Add the digest and app version to the approval record. Restrict write
  access, and require review on the whisper repo's default branch. Note: **no content-hash approval exists
  for app pieces today** (the owner rule at `main.py:4242-4246` is what applies), so the digest approval is a
  new mechanism (Proposed). The registry is **UNVERIFIED** as the team's (the image is on GHCR under
  `in-for-disaster-analytics`, carried).

**Deviation found in Phase 1 (2026-12-02): a digest does not fit the Tapis app record.** Tapis caps
`containerImage` at 128 characters. `docker://ghcr.io/in-for-disaster-analytics/whipser-container@sha256:<64 hex>`
is 133, so app registration rejects it (`TAPIS_JSON_VALIDATION_ERROR ... containerImage: expected maxLength: 128,
actual: 132`). Phase 0 therefore pins the immutable commit tag `sha-63c68c4` (image digest
`sha256:4effaea48e2e545559b9a131d9be9a674ac7f27b7f071ddd4bbf86e144dd3793`). Proposed change to Decision B: pin a
commit tag in the app record, exempt that tag from pruning, and have the approval check resolve the tag to its
digest and compare it with the approved digest. A shorter registry path that fits the digest is the alternative.
Needs user approval before Phase 3.

**Also found:** the whisper repo's CI trigger `branches: "*"` does not match branch names containing `/`, so
`feat/...` branches build no image. Phase 1 used the branch `transcribe-folder`.

**Code claims verified in this pass (2026-12-02, worktree `svo-adapter-service/`).** See the list in
Current code. The changed citations: the `OUTPUT_FILE_PATTERN` definition is at `tapis.py:239` and its check
at `tapis.py:248-249` (the draft said 249 only).

### Phase 2 implementation (2026-12-02, branch `feat/transcription-adapter`)

Built in `svo-adapter-service` from this spec. Adapter suite: 4 failed / 1524 passed on a clean
`origin/develop` (1dce78d), 4 failed / 1612 passed after (the same 4 `test_demo_api` tests).

**Found UNVERIFIED, now verified.**

- *Gather retry loop.* It exists: `gather_piece.py` retries a resource `FETCH_TRIES` (3) times on a
  `Transient` (5xx, 408, 429, network, a body shorter than its `Content-Length`), waiting 1 s then 2 s. The
  earlier "no retry loop found" was wrong. What was missing: a longer, configurable backoff, and resume.
- *The `tapis_token` env gap was real, and wider than described.* `env_keys` was every env name in the
  piece's `env_from_args` that is also a task input, and the task always has `TAPIS_TOKEN`, so an env binding
  named `TAPIS_TOKEN` put the runner's token in the job's environment. The new `TOKEN_*` inputs would have
  been reachable the same way.
- *Keeper refuses after cancel or finish:* yes. `fetch_run_token` (`main.py`) serves only a
  run that is `running` or `submitting`, inside its deadline, and releases the stored token otherwise.
- *Successful renewal is logged:* yes, `run.token.fetched` with `renewed` and `expires_at`
  (`fetch_run_token`); `poller.renew_stored_token` logs `run.token.renewed`.
- *Ingest reads a `tapis://` folder:* yes, checked offline with a stand-in Tapis Files API against the
  library's `ingest_corpus` (scratch script, run in the library's venv; no repo changed). A folder
  `.../transcripts` lists recursively and gives two documents; `report.json` beside it is never read; a
  transcript whose `text` is short falls back to `chunks[].text`. **The test belongs in the
  Semantic-Sensemaking repo** (the adapter cannot import the library); it is not written there.

**Deviations from the spec as written.**

- *`tapis_token` env binding.* The adapter does not refuse the binding (pieces written for chains carry
  `TAPIS_TOKEN: tapis_token`, and refusing would break them). Instead `env_keys` never includes an input the
  adapter owns (`TAPIS_BASE_URL`, `TAPIS_TOKEN`, `ALLOCATION`, `TOKEN_URL`, `TOKEN_FETCH_TOKEN`,
  `TOKEN_FETCH_EXPIRES`), so none reaches the job; an env name of `TOKEN_*` is refused.
- *Renewal also refuses at submit.* Besides the plan-time refusal when the keeper is off, submit refuses it
  again (the keeper may be turned off after planning) and refuses an app step that is not the runner's own
  piece or an approved one (`APP_STEP_NOT_APPROVED`, 403). Consequence: **every flow with an app step now
  needs the keeper**, not only long ones, and an unapproved app step can no longer run in a flow. The submit
  also arms the keeper for a flow (it was armed only for composite model runs), and a resumed second segment
  with an app step stores its own token.
- *Directory output name.* The contract key is `schema_requirement_json.archived_directory` (beside
  `archived_file`); the app piece's output spec has the separate `directory` field. No migration. The plan
  records `flow_outputs.directories` only when there is one.
- *2e needs the dataset in the request.* The plan has no other source for the bound dataset, so
  `FlowPlanIn.collection_datasets` (input id to catalog dataset) is new. `FlowCollectionIn` is unchanged.
  Binding checks that every file is a resource of that dataset (a selection is fine), reading the dataset with
  the runner's token. Off by default (`flow_collection_bind_to_dataset`).
- *2f counts bytes as limits.* The per-run byte cap sums each collection's byte limit (a gather stops there),
  because file sizes are not known at plan time. A single file given to an ordinary input counts as a file and
  adds no bytes. With binding on, the catalog's declared sizes are recorded as `plan_json.flow.declared_bytes`
  but not enforced.
- *Retry defaults are more patient than before:* 5 tries, waits 2, 4, 8, 16 s (was 3 tries, 1 and 2 s).
- *Limit map location.* `thread_bindings.collection_limits` inside the flow row's existing JSON column, so
  no migration. `flow_graph` checks its form and `_flow_collection_limits` (`main.py`) checks the caps.
- *Hash.* `plan_json.flow.row_sha256` covers the flow row's configuration id, steps, outputs, parameters,
  thread bindings and settings. It is written to the plan, to the `plan_generated` event and to the submit
  event. It records a change; it does not block one.

**Deferred.**

- Per-user quota or an approval step above a threshold (2f), the GPU cost estimate (optional), showing the
  user the dataset names, file count and size before the run (UI), an optional per-flow allow-list of
  datasets (2e). The over-cap message says approval is needed, but there is no approval route.
- Reusing gather output across retries of a run (2d). Re-gather cost stays as before.
- Resume of a job after FAILED (reading the archive on failure; Decision A). Not touched.
- Whether the catalog (CKAN) answers `Range` with `If-Range` for a 1.5 GiB private file is still
  **UNVERIFIED**: resume is tested against a stand-in only, and falls back to a full re-fetch.
- Whether the flow-authoring UI and the `dso-dynamo` MCP keep an unknown key (`collection_limits`) in
  `thread_bindings` when a flow is saved is **UNVERIFIED**; the adapter and its checker accept it.
- The gather task's own 6 h limit is unchanged.

**Review fixes (QA and security, 2026-12-02), recorded as deviations from the block above.**

- *Job env.* `env_keys` now also drops any env whose bound argument is a credential
  (`_INPUT_SECRET_PARAMS`, `tapis_token` included), so `MY_TOKEN: tapis_token` no longer reaches the job.
  The chain path (`tapis._env_variables`, a plain `tapis_job` task) follows the same rule; that is a behaviour
  change for a chain piece that bound a credential into its job env on purpose.
- *App-step checks everywhere.* `_check_app_step_renewal` (keeper configured, step approved) now runs at plan,
  at every submit including a dry run, and at resume. The plan-time keeper refusal was already in place.
- *Empty token.* `_store_run_token` refuses (422 `APP_STEP_TOKEN_MISSING`, run marked failed) instead of
  returning silently; at resume the claim is released and the run stays paused.
- *Run cap counts declared bytes only.* The per-run byte cap sums only the `max_bytes` an author declared in
  `collection_limits`; an input with no limit adds none and stays under the gather's running budget. The file
  cap (500) is unchanged. The message now says an administrator has to raise the limit (there is no approval
  route). Plans made earlier have no declared bytes, so they pass at submit. Author caps are checked again at
  submit.
- *Resource time cap.* `flow_collection_resource_seconds_cap` defaults to 2 h and is never above half of
  `GATHER_MAX_EXEC_SECONDS` (6 h), so three full-length tries fit. The per-try limit is not a total budget: the
  gather's 6 h limit still bounds the sum.
- *Authoring.* model-catalog-api `buildRows` stores `thread_bindings.collection_limits` by input id (it was a
  400 as an unknown role); `ui-react` `flow-authoring.ts` keeps it through a copy, a check and a save. **The
  form has no control to edit the limits yet**; an author sets them by the API or by copying a flow that has
  them. Deferred.
- *Pinning.* The plan now records `plan_json.flow.pieces` (catalog piece, spec id and version, app id, app
  version and image where the piece names them, approval sha) and `row_sha256` covers them. A piece that names
  no app version still runs `${LATEST}`: pinning it needs a live Tapis lookup, so it is **not** done. The hash
  is audit only; nothing compares it. A piece author should set `app_version`.
- *Submit after a 401.* The app piece renews once and repeats the job submit (a 401 means Tapis did not process
  it); any other failed submit is still not repeated. The "no fresh one" message is only used when a fetch was
  tried.
- *Resume hardening.* A 206 is spliced in only if its ETag or Last-Modified equals the first answer's and its
  `Content-Range` total equals the first size; a weak ETag is never resumed on; the spill file is closed on any
  exit.
- *Allocation.* `INVALID_ALLOCATION` (422) at submit unless `^[A-Za-z0-9_-]+$` (all runs). In a flow the
  allocation is a managed argument the submitter cannot send, so there the value is the service's default.
- *Phase 3 blocker, trust rule unchanged.* `_step_untrusted` counts a catalog-registered app piece (one with a
  `mint_etl_process_id`) as untrusted for anyone but its owner. With the checks above running at plan, an app
  piece registered through the catalog by an admin and run by an analyst is refused (403
  `APP_STEP_NOT_APPROVED`). **The user must decide how an approved app piece is recognised (for example a
  content or image approval) before `transcribe-recordings` can be run by analysts. Not changed here.**

- *Planned resolution of the Phase 3 blocker (user decision "A", 2026-12-02).* An app piece gets an explicit
  approval flag, set by an admin through the admin route and tied to the Tapis app id and app version.
  `_step_untrusted` will treat an app step as trusted when it carries an approval for exactly that app id and
  version. **Not implemented in Phase 2**: it changes the catalog schema, so it is Phase 3 work. The trust rule
  in code is unchanged until then.

### Phase 3 implementation (2026-12-02, branch `feat/transcription-phase3`, stacked on `feat/transcription-adapter`)

**Verified live 2026-12-02 (read-only):**
- `app_pinning.resolve_digest` against ghcr.io returns `sha256:0da1e123...` for `sha-36de5ff`, matching GHCR.
- `fetch_app` reads `whisper-transcription-folder` 0.2.2 (owner `wmobley`, image `sha-36de5ff`) from Tapis.

**Standard variables in the dev catalog** (`mintdevapi`, read-only lookup):
- `document_collection__text` exists as `https://w3id.org/okn/i/mint/document_collection__text`, the same prefix the Semantic-Sensemaking pieces use. The piece and flow definitions were corrected from the assumed `geoscienceontology.org/svo/svl/variable/` prefix.
- `recording_collection__audio` and `recording_collection__transcription_report` do **not** exist. They must be registered (a catalog write, with approval) before `--live`.


Code only. Nothing is registered, approved, pushed or deployed. Adapter suite: 4 failed / 1651 passed
before, 4 failed / 1674 passed after (the same 4 `test_demo_api` tests; "before" is the after count less the
23 new tests). `graphql_engine/tests`: 3 new tests.

- **App-piece approval (decision "A").** `PUT /admin/transform-spec-app-approval`
  (superseded: see the review fixes below) is an operator route: `X-Admin-Secret`, the guard every
  `/admin/*` route already has (`_operator_route_guard`). It writes `approved_app_id` and
  `approved_app_version` on `adapter.transform_spec` and a `transform_spec_app_approval_set` event (a separate
  event type, so the stored-source approval page does not read it). `app/app_approval.py` holds the rule:
  `_step_untrusted` counts an app step as trusted when the registry row and the plan step both name the
  approved app id and version. A piece with no pinned version cannot be approved (400), a mismatch with what
  the piece names now is a 409, and a sync that moves the piece to another version lapses the approval (the
  sync upserts never write the columns). Revoking is `approved: false`.
- **Migration** `1771300000048_adapter_transform_spec_app_approval`: two nullable text columns and a check that
  an approval has a non-empty version. `adapter.transform_spec` has select permissions only (anonymous and
  `user`, both given the two columns so planning as the caller can read them); there is no insert, update or
  delete permission for any role, so only the admin secret path can write them. Down drops the columns.
- **Deviation: the approval also covers secret runs.** `_step_untrusted` also feeds
  `_check_secret_run_trust`, so an approved app step now counts as trusted where a run binds the runner's
  secrets (the same trust rule, one place). Say so to the approver: approving an app gives it the runner's
  token and secrets.
- **Deviation: no approver identity.** The admin secret names no person, so the event records no
  `approved_by` (the stored-source route for a signed-in catalog admin records one). A catalog-admin route for
  app approval is not built.
- **Piece and flow definitions** (not registered): `examples/transcribe_recordings_piece.json` and
  `examples/transcribe_only_flow.json`, registered by `scripts/register_transcription_flow.py`. Default is a
  dry run that checks both with the adapter's own `flow_graph` and prints the payloads; `--live` needs
  `MINT_HASURA_ADMIN_SECRET` (piece upsert), `SVO_ADAPTER_ADMIN_ROUTE_SECRET` (sync, then the approval) and
  `TAPIS_TOKEN` (flow `POST /flows`) plus the three URLs, and sends nothing if any is missing. Never run.
  The piece file is named so `register_existing_etl_pieces.py` (public, trusted) does not pick it up.
- **Piece facts.** App `whisper-transcription-folder`, `app_version` **0.2.2**, built from the whisper repo's
  commit `4e9c946` and now registered in Tapis (see the review fixes). `container_image` is left empty in the
  piece: the approval pins the app's own image. Input: file input `recordings`, standard variable
  `recording_collection__audio`. Outputs: position 0 directory `transcripts`
  (`document_collection__text`, `archived_directory`), position 1 file `report.json`
  (`recording_collection__transcription_report`). Positions are 0-based, as `register_existing_etl_pieces`
  stores them. Allocation is not in the piece: the app task reads `ALLOCATION` from the run.
- **UNCONFIRMED, needs a catalog check.** `recording_collection__audio` and
  `recording_collection__transcription_report` are proposed names. `document_collection__text` is assumed to
  live under `https://www.geoscienceontology.org/svo/svl/variable/` like the other variables in `examples/`.
  The flow `version` label `0.2.2` and the software label `Transcription` are my choices.
- **Flow.** One input `recordings` (a collection, so a gather runs first) with `collection_limits` `max_bytes`
  20 GiB (21474836480, which equals the server cap), one step, two outputs. The `thread_bindings` use input
  keys; model-catalog-api rewrites them to input ids.
- **"Transcribe, then analyse": deferred, steps written here.** The Narrative flow row
  (`46a71ea2-e42d-48ee-b455-a92e7b1060ef`) lives in the catalog and its steps are not in any repository, so a
  correct definition cannot be written offline. To build it: (1) read the row (`GET` the configuration with its
  flow steps); (2) `POST /flows` a new flow whose input `recordings` replaces the corpus input, marked a
  collection with the 20 GiB limit; (3) step 1 is `transcribe-recordings` wired from `recordings`; (4) copy
  every Narrative step with its position plus 1, its settings and its other wires, and the output positions
  plus 1; (5) rewire the ingest step's corpus input from the old flow input to `{step: 1, output: 0}` (the
  transcripts folder); the flow outputs and `report.json` stay available as output 1 of step 1; (6) keep the
  Narrative author defaults. Untested for an app step followed by ingest (the Phase 2 stand-in test showed
  ingest reads a `tapis://` folder, not that the wire works in a plan). It is a new flow row (insert-only).
- **Not done.** Registering anything, approving anything, tagging the recordings.

**Review fixes (security and QA, 2026-12-02), superseding the bullets above where they differ.**

- *H1, an approval pins code, not a name.* `PUT /admin/transform-spec-app-approval` is **removed**. The
  approval is `PUT /transform-specs/{id}/app-approval` (`{approved, tapis_app_id, app_version, reason?}`) for a
  signed-in member of `modelcatalog_admin` (Tapis token, checked as the stored-source approval is). Approving
  reads the Tapis app with the approver's token (422 `APP_NOT_FOUND` if absent), records its owner and
  `containerImage`, resolves the image tag to its registry digest (`app/app_pinning.py`: anonymous ghcr.io
  token, `HEAD` of the manifest with OCI and Docker Accept headers, `Docker-Content-Digest`) and fails closed
  with 503 `IMAGE_DIGEST_UNAVAILABLE` if the registry cannot be read. Only ghcr.io images can be pinned.
  Rechecks: the app's owner and image are read again with the runner's token at plan, submit and resume (409
  `APP_CHANGED_SINCE_APPROVAL`, skipped when there is no token); the digest at submit and resume (not at plan);
  and the generated app-piece task reads the app again right before it posts the job. An owner's own run, and
  an ownerless non-catalog piece, are not held to the pins.
- *H2, one resolver.* `app_approval.job_hint` is the only place a step's or spec's job hint is resolved
  (field first, then `parameters_schema_json.tapis`, an empty string counts as missing). The planner's two
  `is not None` copies now call it. An approved step needs its own top-level `app_version` equal to
  `approved_app_version`, so an approved step never runs `${LATEST}`.
- *M1.* `approved_spec_sha256` covers app id and version, `env_from_args`, `file_inputs`, `stage`,
  `app_args`, `max_minutes_arg`, secrets, `sends_data_to`, `container_image`, input and output contracts and
  the declared arguments. Any change lapses the approval. Note a change back to the approved content reads as
  approved again (the content is the same); the app itself is still checked by the pins above.
- *M2.* Approver identity and audit: the approval, `approved_by`, `approved_at`, `approved_reason` and the
  `transform_spec_app_approval_set` event are one Hasura request (two root fields, one transaction). The
  shared-secret approval route is removed, since nothing needs it; the script approves with the admin's Tapis
  token.
- *Migration 048 (edited in place, not merged)* adds `approved_app_id`, `approved_app_version`,
  `approved_app_owner`, `approved_app_image`, `approved_app_digest`, `approved_spec_sha256`, `approved_by`,
  `approved_at`, `approved_reason`, with a check that an approval has every pin. Select permissions (anonymous
  and `user`) get the pins and the hash, not `approved_by`, `approved_at` or `approved_reason` (read from the
  audit event by the adapter's own client). No role has insert, update or delete.
- *App settings reach Tapis.* A piece's `parameters_schema_json.tapis.app_args` maps an app argument name to a
  setting (sent as `parameterSet.appArgs`), and `max_minutes_arg` maps one setting to the job's `maxMinutes`
  (a whole number from 1 to `SVO_ADAPTER_APP_PIECE_MAX_MINUTES_CAP`, default 2880; the task refuses
  otherwise, and the schema's `maximum` refuses at submit). `transcribe-recordings` exposes `batch_size` 8,
  `time_budget_min` 660, `language` en and `max_minutes`; the flow sets `max_minutes` 720. The cap is checked in
  the task, not at plan time.
- *Not in v1.* The app's optional `previous` file input (a second input contract that every flow would have to
  wire or mark optional) and the `excluded/` output (the task fails the step if a declared folder is missing,
  and the app may not create `excluded/` when nothing is excluded: confirm that first).
- *Registration script.* Needs `--yes` after it prints the target hosts and warns that `/admin/sync-from-mint`
  is a full registry sync; https only (localhost excepted); order Tapis app exists, upsert, sync, approve, flow;
  the sync must have created or updated something and named no warning for the piece (it cannot say more);
  stops at the first failure and prints the response body, never headers. **Deviation:** the flow is looked up
  by its fixed `configuration.id` (`GET /flows/{id}/settings`, 404 if absent), not by label, because the catalog
  API has no lookup by label; a second run skips it. Tests fake `_send`.
- *M3.* Withdrawing an approval does not stop runs already started (stated in `docs/api.md`).
- *Tapis app 0.2.2 exists.* It is registered on the portals tenant: `whisper-transcription-folder` 0.2.2,
  owner `wmobley`, `containerImage` `docker://ghcr.io/in-for-disaster-analytics/whipser-container:sha-36de5ff`
  (digest `sha256:0da1e1239d940bb526380a2b240b2e6f83ca91de76f8074d1ab233fee8d73825` per the build). The
  earlier note that 0.2.2 does not exist yet, and the open item to build and register it, are done.

**Rollout to dev (2026-12-03), recorded as deviations.**

- #493 and #494 were squash-merged to `develop` and deployed to dev (migration 048 applied).
- *Front door.* With the front door on, `PUT /transform-specs/{id}/app-approval` was refused
  (`FRONT_DOOR_REQUIRED`): no front door forwards it. #495 opened the route past the front door; it
  keeps its own check (signed in, `modelcatalog_admin`). Verified on dev: an unsigned call gets 401
  from the route, not the front door.
- *Registration without admin secrets.* The registration script no longer needs
  `MINT_HASURA_ADMIN_SECRET` or `SVO_ADAPTER_ADMIN_ROUTE_SECRET`. It inserts the piece through Hasura with
  the user's Tapis token (the catalog records the signed-in user as owner; a piece already there is not
  inserted again), and drops the full `/admin/sync-from-mint`. The approval route copies a piece that is
  not yet in the registry from the catalog, as the stored-source approval route already did. Rejected: the
  full registry sync, which rewrites every piece to add one.
- *Audio variables.* `recording_collection__audio` and `recording_collection__transcription_report` were
  created in the dev catalog (`https://w3id.org/okn/i/mint/`), with the user's approval.
- *Recordings tagged.* All 63 recordings resources carry `mint_standard_variables =
  recording_collection__audio` in CKAN (user's approval; rollback: patch the field back to empty).
- *CKAN Range verified live.* The 1.53 GiB private recording answers `Range` with 206 and a strong ETag;
  `If-Range` with that ETag gives 206, a stale one gives 200 with the whole file. This was UNVERIFIED above.
- *Gap found, not fixed.* The adapter's CKAN sync (`app/ckan_sync.py` `STDVAR_TO_SVO`) maps neither
  `document_collection__text` nor `recording_collection__audio`, so it makes no data objects for either
  dataset. Whether the flow's run path needs them is to be checked at the first live run.

## User feedback / decisions

- 2026-12-02, after Phase 0: "continue with your recommendations". Approved: (1) Decision B amended — pin
  the image by **commit tag** in the Tapis app (a digest exceeds the 128-character `containerImage` limit),
  exempt approved tags from pruning, and have the approval check resolve the tag to its digest and compare
  with the approved digest; (2) repeat-ratio threshold **0.3** (app commit 4e9c946); (3) the spec, status
  Approved; (4) one job for the whole corpus (Decision A outcome).

- 2026-12-02: "ideally our system should be set up for it" (transcription integrated into DYNAMO, not a
  one-off).
- 2026-12-02: asked for this spec, to be written in the worktree for review.
- 2026-12-02: first design review found the spec "approvable after edits"; the edits were applied.
- 2026-12-02: second review (architect, skeptic, security) returned REVISE on three counts. The synthesis is in
  Decisions, "Review outcome". Its changes are folded into this revision. The design is no longer the first
  draft's design (directory output, token renewal, `max_bytes` location, Phase 0, quality gate).
- 2026-12-02, answers to the first open questions:
  - "Who owns the Hugging Face token?" — "I do." The user revokes or rotates it.
  - "We can register this in MINT?" — yes, as an app piece and as the Transcribe-only flow (Phase 3).
  - Granicus recordings: downloaded by the user in a browser.
  - YouTube and Drive in v1: "yes", downloaded locally with yt-dlp, with the user's approval.
  - Transcripts published in `socio-sensing-disaster-recovery`: the user has edit rights there.
  - Speaker labels: open (Open question 4).
- 2026-12-02: "I approve 2 and 3" (Phase 0 hand test; Decision A rule), then "commit and push 1. then do 2 and
  three": branch `transcribe-folder` pushed (63c68c4), test app `whisper-transcription-folder` 0.2.0 registered
  (owner wmobley, tag `sha-63c68c4`), Phase 0 job `2ff31d31-f9ba-4b9b-a53a-33f259aff76b-007` submitted on ls6
  `gpu-a100-small`, allocation PT2050-DataX, 4 files staged at `/scratch/06659/wmobley/whisper-phase0/recordings`.
- 2026-12-02: "lets start with what we have" — the media collection and the private CKAN upload are approved.
- 2026-12-02, allocation (Open question 11, blocking item 9): "this goes through dynamo and we'll select an
  allocation from there." RESOLVED: the allocation is chosen per run in DYNAMO, not fixed in the spec. The code
  already supports it: an app step takes an `ALLOCATION` input and sends it to the scheduler as `-A <allocation>`
  (`svo-adapter-service/app/app_piece.py:94-95`); the adapter supplies `allocation` as a run argument
  (`planner.py:580`), with `tapis_allocation` = `PT2050-DataX` as the default (`config.py:146`). The Phase 0
  hand-run job names its allocation explicitly. Remaining work: the run screen should show the estimated GPU
  hours against the chosen allocation before submit (Phase 2f).
- 2026-12-02, Hugging Face token: the user said the token "is not in .env" (`modflow-suite/.env`, so no local
  service uses it) and "we can continue from there". Recorded as said. Whether the token has been REVOKED at
  Hugging Face, and the rest of the Step 0 sweep, is still to be confirmed by the user; Step 0 stays blocking.
- 2026-12-02, "go with your recommendations" — the user accepted every recommendation in the decision table:
  1. Decision A: decided after Phase 0 by the written rule (one job if 61 h / speed x 1.5 fits the queue's max
     walltime and the 48 h function cap, `config.py:133`; otherwise a fixed number of batch steps). The app
     writes each transcript atomically and skips existing ones.
  2. Decision B: pin the whisper image by digest in a team-controlled registry, exempt approved digests from
     pruning, add digest + app version to the approval check, require review on the whisper repo's default branch.
  3. Token renewal: the architect's design (TOKEN_URL + fetch credential, one retry on 401/403, shared snippet),
     failing closed with a clear error when the keeper is not configured.
  4. Output: a declared `transcripts/` directory output, plus a test that the ingest piece reads a `tapis://` folder.
  5. `max_bytes`: author-set on the flow row, server cap 20 GiB, covered by the flow-row hash.
  6. Run limits: 500 files and 20 GiB per run; larger runs need approval.
  7. Analyst access: analysts join `socio-sensing-disaster-recovery` as members (read-only).
  8. Registration approver for `transcribe-recordings`: the user, through the admin approval route.
  9. Speaker labels: off for v1.
  10. Quality thresholds: WER below 25% against captions; fewer than 50 words = empty; repeated-n-gram
      threshold set from the Phase 0 results.
  11. Retention: run scratch deleted 14 days after a run; recordings from private datasets never go to shared
      archives.
  Also accepted: the four-file Phase 0 spike (ordinary, 3 h, corrupt, silent).
- **Still pending from the user:** Step 0 confirmation (revocation and the sweep; history scrub owner); the
  go-ahead to run Phase 0 once Step 0 is done; the transcript licence (blocks publication only).

## Appendix

### Contradictions found in the code (against the brief's facts)

1. **Gather folder name.** The brief says `inputs/<input>/`. The code writes to `inputs/<gather id>/`, where the
   gather id is `gather-1`, `gather-2`, and so on (`app/gather_piece.py:63`, `app/main.py:2749`; verified
   2026-12-02). The folder name is not the flow input's name.
2. **`_flow_inputs` was not found.** The brief names `tapis.py _flow_inputs`. It is called at `tapis.py:871`
   (verified 2026-12-02), so it exists. Its definition was not re-read in this pass.
3. **The per-input size override is not in the request.** The field is read from the collection
   (`tapis.py:965`), but no request model or route sets it (`models.py:138-144`, verified). A runner cannot
   raise it.
4. **Recordings from the catalog links: 9 or 13? (resolved 2026-12-02, carried).** 13 = the catalog's 7 YouTube
   and 2 Drive links, plus 4 CONVERGE forum recordings embedded (YouTube) in 4 of the catalog's HTML pages.
   Each is recorded in `SOURCES.csv`.
5. **Flow approval (new, verified 2026-12-02).** The brief implied an approval covers flows. No flow-level
   approval or hash exists in `app/`. Only stored piece source has one (`stored_source.py:235-241`).

### Brief facts I could not check

- The CKAN resource counts, notes, licence and spatial extent were verified with `package_show` (carried). The
  Granicus links answer 403 to scripts (carried).
- The dev flow ids, including `057c2652...` (dev catalog data, not repo data). The marker is verified by code
  (`flow_graph.py`), not by data.
- The ls6 queue waits (user report). The `gpu-a100-small` maximum walltime (**UNVERIFIED**).
- The GPU speed of the Whisper app on `gpu-a100-small` (**UNVERIFIED**, measured in Phase 0).
- The Semantic-Sensemaking dev flow ids (not in the repo).
- Whether Tapis keeps outputs of a timed-out or failed job (**UNVERIFIED**; Phase 0).
- `run_tokens.py:178` (JWT `exp`) and `gather_piece.py` catalog-host enforcement were not re-read in this pass.
- The captions folder path, the 0.1.5 app's registered contents, and the `tapis.py:1287` gather loop's effect
  beyond the lines read (carried or **UNVERIFIED**).

- 2026-12-02, trust rule for catalog-registered app pieces: option A chosen. An admin approves an app piece
  through the admin route; the approval names the Tapis app id and app version, and `_step_untrusted` trusts an
  app step only when the approval matches both exactly. Scheduled for Phase 3 (catalog/schema change); the code
  keeps the current rule meanwhile.
