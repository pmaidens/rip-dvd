# rip-dvd

`rip-dvd` preserves DVDs as Original Disc Archives and schedules reviewed
encodes for a media library. The supported deployment has a Next.js operator
interface, separate Archive and Encode Workers, and a server-local JSON CLI.
The CLI and web interface call the same application operations against the same
SQLite catalog. The CLI does not call the web service.

## Requirements

- A native Linux Docker Engine with the Docker Compose plugin
- Git for installation and reviewed updates
- A supported optical block device and matching SCSI-generic device
- Writable storage for the Media Library and Original Disc Archives
- Node.js 22.23.1 for deployment administration scripts

The production images contain the required HandBrake, ffmpeg, `lsdvd`, and
optical-drive utilities. They do not depend on host installations of those
tools.

## Quick Start

Clone the repository into a stable server directory, configure the Compose
deployment, build it, and start it:

```bash
git clone https://github.com/pmaidens/rip-dvd.git /opt/rip-dvd
cd /opt/rip-dvd
cp .env.example .env
./scripts/compose-build.sh
./scripts/compose-start.sh
```

Install the server-local command for the current user:

```bash
./install.sh
```

Use `--system` for `/usr/local/bin`:

```bash
sudo ./install.sh --system
```

Bare invocation returns JSON help. Commands are noninteractive and write one
JSON document to stdout:

```bash
rip-dvd
rip-dvd health
rip-dvd inspect detected-discs
rip-dvd generate-key
```

See [the operator CLI guide](apps/operator-cli/README.md) for JSON contracts,
exit codes, mutation replay, structured inputs, previews, and background work.

## Retired legacy command reference

The former interactive Python commands below are retained only as migration
context. The installed `rip-dvd` command rejects each form with
`LEGACY_COMMAND_RETIRED` and points to the corresponding JSON workflow.

### Interactive mode

```bash
rip-dvd interactive
```

This former mode scanned the disc and prompted for selections. The replacement
is noninteractive. Inspect Detected Discs and submit an Archive Request with an
explicit mutation key.

### Scan Only

```bash
rip-dvd scan
```

Lists DVD titles, durations, chapter counts, audio streams, subtitle counts, and a rough classification. This does not rip anything.

### Rip the Main Feature

```bash
rip-dvd rip
```

Scans the disc, saves a full-disc ISO under the originals library, and queues HandBrake's own main-feature selection for the final movie file. This avoids treating an unusually long decoy, multi-angle title, or episodic title as the movie solely because of its duration.

Provide a manual title and year when disc metadata is missing or unhelpful:

```bash
rip-dvd rip --name "The Matrix" --year 1999
```

Preview the planned command without ripping:

```bash
rip-dvd rip --name "The Matrix" --year 1999 --dry-run
```

### Rip a Specific DVD Title

```bash
rip-dvd title 3 --name "Movie Title" --year 2001
```

Use this after `scan` when you want to override HandBrake's main-feature selection. The full disc is still archived; title `3` is recorded as the title to encode later.

### Rip the Main Feature Plus Extras

```bash
rip-dvd extras --extras 2,3,4 --name "Movie Title" --year 2001
```

This archives the full disc once, then queues the main feature plus selected bonus titles. Extras encode into an `extras/` folder inside the movie directory.

You can also pass extras positionally:

```bash
rip-dvd extras 2 3 4 --name "Movie Title"
```

### Encode Pending Jobs

```bash
rip-dvd queue
```

Shows archived discs and whether each queued title is pending or already encoded.

```bash
rip-dvd encode
```

Before a library is migrated to SQLite, this finds pending jobs from
`.rip-dvd.json` sidecars and encodes any job whose final output does not exist.
Encoding is written as Matroska to a hidden work file without a media extension,
then atomically published at the final `.mkv` path only after HandBrake succeeds.
Interrupted encodes therefore remain pending and are retried, and Jellyfin does
not see an in-progress `.mkv` filename. The original ISO is never deleted.

By default, `encode` lowers CPU and I/O priority when `nice` and `ionice` are available:

```bash
rip-dvd encode --watch --interval 600
```

Use `--watch` to keep checking for newly archived discs, `--limit 1` to process one job and exit, or `--normal-priority` to run without lowering priority.

### Original Backups and Queue State

Each archived disc is stored as a full-disc ISO:

```text
/srv/media/DVD Originals/Movie Title (2001)/Movie Title (2001).iso
```

The adjacent sidecar records the queued encode jobs:

```text
/srv/media/DVD Originals/Movie Title (2001)/Movie Title (2001).rip-dvd.json
```

Before SQLite migration, the sidecar is the durable queue. It is written
atomically and records a fingerprint derived from the disc label and complete
DVD title map. If an ISO already exists at the intended path, `rip-dvd` reuses
it only when that fingerprint and the recorded source path match the inserted
disc; otherwise it stops without changing the backup or queue.

A job is pending when its source ISO exists and its final output `.mkv` does not. A job is complete when the final output exists. Failed or interrupted partial files are moved aside with a `.failed` suffix before retrying. The ISO remains as the long-term original backup either way.

## Maintenance workflows

### Audit Original Disc Archives

The repository includes a read-only audit for DVD Original Disc Archives. It
compares the catalog size, Archive Boundary Evidence, actual file size, Disc
Inspection capacity, and the bounded ISO 9660 or UDF geometry used by normal
archive publication.

Submit a tracked audit against the Compose deployment with a mutation key:

```bash
rip-dvd \
  submit-archive-audit --key <key> \
  --limit 100 \
  --concurrency 2 \
  --file-timeout-ms 5000 \
  --runtime-timeout-ms 120000
rip-dvd \
  inspect archive-audits <audit-run-id>
rip-dvd \
  wait archive-audits <audit-run-id> --timeout-ms 120000
```

The submission returns a durable run ID immediately. The Archive Worker reads
the catalog through the existing bounded read-only projection and retains each
path-free finding in SQLite. A later CLI session can inspect progress or wait
for the same run. Repeating the same key and bounds returns the original run;
reusing the key with different bounds fails.

`resultStatus: complete` means the worker finished the selected bounded set.
`truncated: true` means more matching archives exist beyond `--limit`.
`resultStatus: incomplete` includes an `incompleteReason` and retains any
findings completed before the runtime bound. A worker failure records `failed`
without discarding findings already retained. Findings link to supported
operation detail and show the read-only filesystem verification action when it
can gather more evidence. The audit never changes archive files, creates
Archive Requests or Archive Jobs, submits verification, or performs repairs.
Archive paths and raw filesystem errors are not included in results.

The direct `pnpm audit:archives` command remains available for an untracked
one-shot maintenance report. Set `RIP_DVD_DATABASE_PATH` and
`RIP_DVD_ORIGINALS_LIBRARY_PATH` before running it locally.

The primary classifications are `definite_truncation`,
`suspicious_capacity_reuse`, `consistent`, `size_mismatch`, `missing_file`,
`malformed_metadata`, `unsupported_layout`, `containment_rejection`,
`not_regular_file`, `read_error`, and `read_timeout`. Only supported filesystem
geometry beyond EOF is definite truncation. Repeated capacity across distinct
media generations on one Optical Drive is reported separately as suspicious
and is never promoted to proof of truncation by itself.

The defaults cap the audit at 100 archives, two concurrent file helpers, five
seconds per file, and two minutes overall. The hard limits are 1,000 archives,
eight helpers, 30 seconds per file, and ten minutes overall. A `truncated` value
of `true` in the report means more matching archives remain outside the chosen
record limit.

### Import legacy sidecars into SQLite

After configuring the TypeScript application, import an existing originals
library once with:

```bash
pnpm import:legacy-sidecars -- \
  --database /srv/rip-dvd/rip-dvd.sqlite \
  --originals-library "/srv/media/DVD Originals"
```

Historical schema-2/3 cutover markers do not contain immutable archive and
queue-state snapshots. Their ordinary retry path therefore fails closed. After
verifying that the bounded surviving sidecars, output files, and ISO objects
still describe the intended cutover state, an operator can explicitly recover
them with `--recover-historical-cutover`; without that flag the importer never
reinterprets their mutable filesystem state.

The command also accepts `RIP_DVD_DATABASE_PATH` and
`RIP_DVD_ORIGINALS_LIBRARY_PATH`, and `--json` emits a machine-readable report.
It recursively reads `.rip-dvd.json` files, imports valid Original Disc
Archives, Disc Selections, Media Items, Encoding Profiles, and Encode Jobs, and
reports invalid jobs and duplicate records without making their imported jobs
eligible. Partially invalid sidecars leave a repair marker whose next run reads
the live sidecar again, so repaired jobs omitted from the first snapshot can be
captured. If any sidecar is wholly corrupt, oversized, missing its archive, or
otherwise cannot be represented in the cutover snapshot, the command leaves
the entire legacy queue active; after that sidecar is repaired, re-running the
command imports the complete bounded inventory. Encode Job completion is
inferred from the final output file only when the job is first imported.
Re-running the command is safe and preserves every existing SQLite Encode Job
status, output, priority, progress, and error.

Before publishing records from any parseable sidecar, the command atomically
clears catalog review and sets a persistent cutover fence for every related
existing archive, then writes and
synchronizes a `.rip-dvd-sqlite-catalog` cutover marker at the originals-library
root. This makes affected SQLite jobs ineligible before the marker becomes
durable. If marker publication fails, no imported SQLite records are committed
and the staged archives remain pending review. If the process stops after
publication, rerunning the command resumes the idempotent import while the
legacy queue remains inactive. A parser, persistence, transaction, or
captured-source conflict durably changes the marker to `repair`. The repair
marker still disables legacy commands, but a later complete, parseable live
inventory can replace its failed snapshot after the sidecar or archive is
repaired. Every previously captured sidecar must still be present before repair
can retire the marker. Every retry re-fences those captured archives before an
incomplete live inventory can return. The SQLite fence blocks review completion and Encode Job
enqueue, requeue, and claim until the entire captured batch succeeds. Existing
Media Item fields and Disc Selection labels remain SQLite-authoritative even
during initial cutover. Imported catalog
review boundaries are published only after the complete captured batch
validates and only when the archive has not changed since review was staged, so
neither an earlier job nor a concurrent human selection can cross the review
boundary. The marker also records the immutable legacy-job configuration
captured at cutover, so a later retry reports sidecar conflicts without
confusing them with an authoritative SQLite requeue. A legacy schema-1 marker
that lacks that snapshot is preserved, rather than upgraded, whenever SQLite
cannot corroborate every job; the report then requires explicit operator
recovery instead of guessing whether the sidecar changed after cutover. The
importer and legacy archive/encode commands share kernel-held library-scoped
locks: durable cutover
intent prevents new legacy batches from starting, then waits without a
batch-duration timeout for in-flight work to drain. Locks are released by the
operating system after a process crash and do not rely on PIDs or mutable owner
paths. The command never writes the sidecars themselves. The marker makes SQLite
the enforceable queue authority: legacy `interactive`, `rip`, `title`, `extras`,
`queue`, and `encode` commands refuse that library, so use the SQLite catalog
and workers instead.

## Retired join command

The former `rip-dvd join` media-file utility is retained only as migration
context. The installed command rejects it with `LEGACY_COMMAND_RETIRED`; it has
no JSON CLI replacement. Use a separate media tool when concatenation is still
required.

## Optional TMDB lookup

Set a TMDB v3 API key to let the CLI and web Catalog identify movies and TV
shows from disc volume labels. Docker Compose forwards the key to both the
operator CLI and web services.

```bash
export TMDB_API_KEY="your-api-key"
rip-dvd catalog-review suggest synthetic-archive-id
```

For the web Catalog, restart the web service after setting the value:

```bash
docker compose up -d web
```

Both Catalog interfaces also accept a TMDB API read access token instead of a
v3 API key:

```bash
export TMDB_API_TOKEN="your-api-read-access-token"
rip-dvd catalog-review suggest synthetic-archive-id
docker compose up -d web
```

To choose a specific candidate returned by lookup, repeat `catalog-review
suggest` with `--tmdb-id <id> --media-type <movie|tv_show>`. Create or update
manual catalog records through `rip-dvd media-item`; run
`rip-dvd help media-item` for its JSON inputs.

Disc Identification can show uncropped posters alongside title search results.
Set `TMDB_ARTWORK_PERMISSION=true` only when your terms or agreement permit
acquiring and retaining the provider renditions and image metadata indefinitely.
Compose passes this setting to both the web and CLI. With permission off, the
dialog uses local placeholders and the media endpoint withholds cached art.

Use the search result's `queryId` and the candidate's `previewHandle` with
`rip-dvd disc-identification preview <disc-record-id> --query-id <query-id>
--handle <preview-handle>`. Preview files live in `artwork/v1` beside the SQLite
database on the persistent application volume. The database indexes immutable
versions. Refreshing discovery leaves earlier versions available, and the cache
has no automatic expiration or eviction. Removal after withdrawal is manual.

Disc intake can use a Movie or TV poster on the disc face and a transparent
title logo above the hub. Enable `TMDB_ARTWORK_COMPOSITION_PERMISSION=true` as
well when your terms or agreement permit the circular crop, centre hole and
logo composition. An identified TV disc can use its selected Season poster.
The Show supplies the fallback poster and logo. The browser keeps the local
title, drive state and progress readable and links to TMDB Credits.
[TMDB attribution requirements](https://developer.themoviedb.org/docs/faq)

Use `rip-dvd artwork show <disc-record-id>` to inspect the saved preference,
effective artwork, provenance, and fallback reason. Pass `--subject-revision` to guard the
read and `--width` to select a rendition for a different display width. The
CLI defaults to 704 device pixels. The browser measures the displayed disc
and requests the smallest configured rendition that fits its pixel density.
The web and CLI share the same cached versions and check for provider updates on
first need and on revisit at least 30 days after successful discovery.
Provider outages and omitted results leave permitted cached images usable,
including when the display size changes.
Set the shared preference under **Settings → Artwork language**. It defaults
to English. Discovery ranks the preferred language first, followed by untagged
images, the original language and English, skipping repeats. Within a
language, higher rating, vote count and resolution take precedence, followed
by provider asset ID for ties. Rip DVD reuses discoveries for the selected
language and keeps cached renditions available. The preference applies to
automatic posters and logos and leaves the local display title independent.
[TMDB image language documentation](https://developer.themoviedb.org/docs/image-languages)

Open **Change artwork** to check for current posters or choose a permitted
cached poster while offline. **Use generic artwork** shows the local disc and
title. **Reset to default** restores automatic selection. Each Disc Record
keeps its own preference. A pinned poster keeps its exact rendition, even if
the provider updates the image. If the file goes missing, Rip DVD restores it
only when the provider supplies bytes with the original digest. Until then,
the local disc and title appear and the pin is retained.

The CLI's `artwork options <disc-record-id>` checks for current options. Pass
the returned `subjectRevision` and `artworkRevision` as
`expectedSubjectRevision` and `expectedArtworkRevision` when calling
`artwork select`, `artwork use-generic`, or `artwork reset` with a mutation key.
For `select`, also pass the exact `versionId` from the chosen option's `media`.

To withdraw all provider artwork, disable `TMDB_ARTWORK_PERMISSION` in the web
and CLI environments. To withdraw an individual asset, an administrator can
mark its provider identity during cache maintenance. Bind the affected opaque
version ID to `:version_id` in the following SQLite statement.

```sql
INSERT OR IGNORE INTO artwork_withdrawals (provider_asset_id)
SELECT provider_asset_id FROM artwork_versions WHERE version_id = :version_id;
```

This stops media delivery and rediscovery of that asset across renditions.
Stop the web service and let any running CLI artwork operations finish before
purging files or version rows. When deleting version rows, enable foreign keys
with `PRAGMA foreign_keys = ON` on the maintenance connection. Set
`artwork_default_discoveries.result` to `withdrawn` for pointers to those
versions before deleting them. Retain the withdrawal marker so later discovery
still skips the withdrawn asset.

## Installing as a command

The installed wrapper runs the production `operator-cli` image from this
checkout. Keep the checkout in place so the wrapper can load its Compose model
and deployment configuration.

Use the installer from the checked-out repository:

```bash
./install.sh
```

The default install creates `~/.local/bin/rip-dvd`. To install system-wide,
run:

```bash
sudo ./install.sh --system
```

## Updating

The wrapper follows this checkout. Use the reviewed deployment controller
documented below. It freezes one target commit, creates a database backup,
builds every production image, migrates, starts the runtime, and verifies it.

## Testing

Run the unit tests with:

```bash
python3 -B -m unittest discover -s tests
```

The tests cover pure planning logic and CLI workflow boundaries, including archive identity checks, atomic sidecar updates, queue discovery, interrupted encodes, final-file publication, and progress streaming. They do not require a DVD drive.

### TypeScript runtime

Install the workspace dependencies and validate the TypeScript skeleton with:

```bash
pnpm install
pnpm check
pnpm build
pnpm test:operator-cli-deployment
```

The TypeScript runtimes use Node.js 22.23.1 and pnpm 11.15.1, matching the
Docker images and workspace metadata. `pnpm check:toolchain` fails unless the
running tools and both Docker stages match those exact project pins; the
supported Node range therefore starts at 22.23.1. When that exact toolchain is
not installed on the host, run the same frozen-install check, database migration
check, tests, and build with `docker compose --profile validation build validation`.

`pnpm test` runs up to two Vitest package suites at a time. By default, each suite
uses up to 25% of available CPUs for workers, rounded to the nearest whole worker
with a minimum of one. These limits reduce contention among integration tests
that launch subprocesses.

`pnpm test:operator-cli-deployment` builds the production CLI image in an
isolated Compose project and runs real-process checks for JSON help, missing
keys, malformed input, background submission and status, and independence from
the web service.

### Pre-push checks

`pnpm install` automatically installs the pre-push hook in Git checkouts when
it installs development dependencies. Migrate any existing custom pre-push
hook to Lefthook before installing. The hook runs `pnpm check` and
`python3 -B -m unittest discover -s tests`. Git blocks the push if either check
fails. Run `pnpm exec lefthook run pre-push` to run both checks without pushing.

### HTTP browser compatibility

The dashboard supports ordinary HTTP origins. Browser code must use
`createMutationKey` from `apps/web/lib/mutation-key.ts` for mutation keys.
`crypto.randomUUID()` requires a secure context and is unavailable on ordinary
HTTP hosts, even though it works on localhost.

`pnpm lint` enforces ESLint's `no-restricted-properties` rule against
`randomUUID` property access in web components, shared web libraries, and pages.
API routes, server-only libraries, and test fixtures are excluded. The rule
covers direct access, literal bracket access, aliases, and destructuring; it
is not a general detector for every secure-context API or dynamic property name.
Lint runs as part of `pnpm check` and the web production build, including Docker
web builds. Keep the regression tests for the shared helper and HTTP archive
submission as well.

The browser suite uses `http://rip-dvd.test:3100`, mapped to loopback inside
Chromium. Unlike localhost, that hostname is not a secure context. The archive
request test asserts this and verifies that clicking the button creates a
request that survives a page reload. This catches failures in the built app
that a property restriction alone cannot detect. The hostname mapping does not
require DNS or hosts-file changes. Run `pnpm test:browser` when changing browser
mutations or adding browser APIs.

### Catalog Review browser validation

Install the Playwright Chromium browser once:

```bash
pnpm --filter @rip-dvd/web exec playwright install chromium
```

Run the deterministic Catalog Review browser suite with:

```bash
pnpm test:browser
```

The command builds and starts the production web app, seeds isolated Catalog
Review fixtures under `apps/web/test-results/`, and runs the workflow at
1440×1000 and 390×844. It covers keyboard-only mapping and job-free correction,
filters, bulk proposals, Review Coverage, corrected/replacement content, long
labels and stream lists, accessibility state and error associations, and
horizontal-overflow checks. Run it alongside the standard validation commands
when changing Catalog Review presentation or interaction behavior.

The shared `@rip-dvd/config` package validates the runtime environment for the
web app and both workers. Copy `.env.example` to `.env` when overriding the
Docker Compose defaults. Compose fixes the database and library paths to
`/data/rip-dvd.sqlite`, `/media/movies`, and `/media/originals` so they always
remain inside the declared persistent mounts. Direct, non-Compose launches can
still set those three `RIP_DVD_*_PATH` variables through the shared loader.
DVD archiving has no elapsed-time or inactivity cutoff. Initial copy, rescue
and recovery, helper authorization, and archive validation keep running until
they complete, encounter an actual failure, or the operator cancels the Archive
Request. A silent or slow archive continues to occupy its drive and worker slot.
Cancel it from the dashboard or with
`rip-dvd cancel-archive-request --key <key> --archive-request-id <id>`.
Cancellation stops the helper and retains
request-owned resumable rescue state. The request remains cancellation requested
until the worker confirms the helper has closed, so a blocked kernel read cannot
release the drive or partial image for another writer prematurely.

`RIP_DVD_ARCHIVE_STALL_TIMEOUT_MS` has been removed. Existing environment values
are ignored. Small drive identity, media-generation, capacity, and inspection
probes still have deadlines, as do lock acquisition and separate read-only
Archive Audits. Per-command SCSI timeouts still report actual I/O failures.
Worker leases still renew throughout an archive, including periods without
progress. CLI `wait --timeout-ms` limits only the wait for a response and does
not stop the archive.

### Server-local JSON commands

The installed `rip-dvd` command runs the complete JSON CLI in the production
`operator-cli` image. It uses the shared SQLite catalog and mounted libraries
without starting or calling the web service. For example:

```bash
rip-dvd health
rip-dvd readiness
rip-dvd inspect disc-inspections
rip-dvd inspect archive-requests synthetic-request-id
rip-dvd wait archive-requests synthetic-request-id --timeout-ms 30000
rip-dvd generate-key
rip-dvd submit-filesystem-verification --key 00000000-0000-4000-8000-000000000001 --target original_disc_archive --id synthetic-archive-id
rip-dvd submit-archive-audit --key 00000000-0000-4000-8000-000000000002 --limit 100
rip-dvd inspect filesystem-verifications
rip-dvd inspect archive-audits
rip-dvd wait filesystem-verifications synthetic-run-id --timeout-ms 30000
rip-dvd help
```

For a local checkout, build `@rip-dvd/operator-cli`, then run
`node apps/operator-cli/dist/entry.js health` with
`RIP_DVD_DATABASE_PATH`, `RIP_DVD_MEDIA_LIBRARY_PATH`, and
`RIP_DVD_ORIGINALS_LIBRARY_PATH` set to the same paths the application uses.
The command opens SQLite directly and closes it before exiting. The configured
library directories must exist.

Each invocation writes one JSON document to stdout. `health` returns the same
database status as `/api/health`. `readiness` returns the same versioned active
work and Optical Drive snapshot as `/api/deployment-readiness`; it describes
deployment activity rather than promising that every drive can start work.
`inspect <kind>` lists at most 50 records by default, with `--limit 1..100`.
`inspect <kind> <id>` returns one record with its relationships, evidence, and
known action eligibility where applicable. Encode Job detail pages retained
output generations with `--limit 1..100 --offset <n>` and returns the next
offset when more generations exist. The supported kinds are
`optical-drives`, `detected-discs`,
`disc-inspections`, `archive-requests`, `archive-jobs`,
`original-disc-archives`, `encode-jobs`, `archive-audits`, `filesystem-verifications`,
`worker-incidents`, and `activity`.
Disc Inspection detail includes every persisted attempt and its source
continuity and settled-capacity evidence. Archive Request detail keeps intent
separate from Archive Job attempts. Archive and job detail includes the
persisted integrity, boundary, progress, and failure evidence. The equivalent
web read is `GET /api/operations?kind=<kind>&id=<id>`; omit `id` for a list.
Use matching `limit` and `offset` query parameters for Encode Job output
history. `encode-output inspect <artifact-identity>` reports the persisted
validation evidence only when it applies to the observed file and the media
probe succeeds; otherwise validation, completeness, and media fields remain
explicitly unknown. When inspection reports export as available,
`encode-output export <artifact-identity> --destination <path>` copies the
identity-bound canonical file to a new path on the CLI host. It returns JSON
metadata and provenance on stdout, never media bytes. The command rejects an
existing destination and reports stable JSON reasons for missing, changed, or
unsafe source files. The installed wrapper copies exports back from the service
with `docker cp` and atomically publishes a mode-0600 file without clobbering an
existing caller destination. It supports a remote Docker daemon without mounting
the caller's directory, and JSON reports the caller's resolved destination.

A complete validation-failed output can be kept separately through the Encoding
view or `encode-output keep-preflight <artifact-identity>`. Review the returned
failure, immutable source, validation identity, complete-file proof, normal
destination and required acknowledgement. Submit
`encode-output keep <artifact-identity> --key <new-key> --json '<review>'`, where
`<review>` contains the exact `validationIdentity`, `previewToken` and
`"acknowledged": true`. The command also accepts `--file` or `--stdin`.
Keep recomputes the shared preflight, holds a shared kernel flock on the exact
retained inode through commit, and rechecks file and database authority. Its
read-only descriptor works on read-only media mounts without creating a lock
sidecar, including for a first failed artifact with no normal output or lock file.
Keep leaves the normal destination's worker publication lock available to newer
encode claims. Filesystem checks run before SQLite's short writer transaction; the
transaction authenticates the immutable retained-artifact and cleanup/publication
fences. Retained failed files have no admitted writer. The flock excludes
cooperating inode writers across proof and commit; an external process that
ignores advisory locks can still alter a file after its last checked observation.
Keep does not make media immutable against external administration. Changed
evidence rejects the entire decision with current identities and blockers. Retry an uncertain response with the same key and input to retrieve its
recorded result. A changed input with the same key conflicts. Inspection reports
the persisted Keep evidence separately from inspection acknowledgement. The job
stays failed, and normal library output is untouched. Unknown media inspectability
does not alone block Keep of a complete stable file. Historical failures without
retained artifact authority cannot be kept. New-format admission remains closed
pending the combined release gate.

`wait <kind> <id> --timeout-ms <milliseconds>` polls existing Disc Inspection,
Archive Request, Archive Job, Encode Job, archive audit, or filesystem verification state for up to one hour. It returns
`outcome: settled` with the current record when work reaches a terminal or
attention-needed state. Timeout returns `outcome: timeout` with current state
and never cancels work. The optional `--poll-ms` range is 100..5000 and
defaults to 500.
`help`, `help health`, and `commands` describe the available commands and
inputs. Exit code `0` means the command completed, `1` means a configuration
or application operation failed, `2` means the invocation is invalid or its
record was not found, and `3` means a wait timed out.
Failures return a stable JSON `error.code` without database paths or raw
exceptions. Diagnostics, if emitted, go to stderr.

### Submit an Archive Request with a mutation key

Generate a key before submitting. This command does not open the database or
create work:

```bash
rip-dvd generate-key
```

It returns `{"mutationKey":"<key>"}`. Keep that key and submit an Archive
Request for a Detected Disc ID from the application's current disc view:

```bash
rip-dvd \
  submit-archive-request --key <key> --detected-disc-id <detected-disc-id>
```

The result has an `archiveRequest` object with its durable `id`, target
`detectedDiscId`, `status`, `priority`, `createdAt`, and `updatedAt`. It returns
as soon as the request is committed. A worker creates Archive Jobs only when
it starts attempts. `help submit-archive-request` describes both required
options. A missing or malformed key fails before database access with
`INVALID_MUTATION_KEY`. A key reused with another target or operation fails
with `MUTATION_KEY_CONFLICT`.

Repeat the same command with the same key and target if the response is lost.
The application returns the original submission result, including its original
status and timestamps, even if the request has since progressed. Current work
state comes from `inspect archive-requests <id>`. A fresh key
does not override archive eligibility rules. The web Archive Request endpoint
uses the same durable replay record; its POST body contains `detectedDiscId`
and `mutationKey`, and the dashboard retains a pending key for a retry after a
failed response.

### Run filesystem verification

Submit an archive or Encode Job output check with a key created before the
request. The command returns a durable verification run ID as soon as the work
is queued. Repeating the same key and target returns the original submission.

```bash
rip-dvd \
  submit-filesystem-verification --key <key> --target original_disc_archive --id <archive-id>
rip-dvd \
  inspect filesystem-verifications <run-id>
rip-dvd \
  wait filesystem-verifications <run-id> --timeout-ms 30000
```

Use `--target encode_job_output --id <encode-job-id>` for an output. The Archive
Worker executes queued checks. Run detail retains its queued, checking, or
completed phase and the result after the CLI exits. `completed` means the
accessibility check ran; `resultStatus` can still be `missing`, `inaccessible`,
or `error`. `failed` records a worker failure and keeps the prior target result.
Verification checks path accessibility and recorded archive size where known.
It does not repair files or prove content integrity.

### TypeScript roadmap and implementation frontier

[GitHub issue #5](https://github.com/pmaidens/rip-dvd/issues/5) is the umbrella
PRD for the Dockerized TypeScript application, not an implementation ticket.
Future agents should select the first open child whose listed blockers are
closed, then implement only that child. The intended dependency order is:

1. Runtime and control-plane foundation: [#6](https://github.com/pmaidens/rip-dvd/issues/6)
   → [#7](https://github.com/pmaidens/rip-dvd/issues/7) →
   [#8](https://github.com/pmaidens/rip-dvd/issues/8) →
   [#9](https://github.com/pmaidens/rip-dvd/issues/9).
2. Catalog inputs after the foundation: [#10](https://github.com/pmaidens/rip-dvd/issues/10)
   and [#11](https://github.com/pmaidens/rip-dvd/issues/11), plus drive discovery
   [#12](https://github.com/pmaidens/rip-dvd/issues/12) after #8 and #9.
3. Preservation and review: [#13](https://github.com/pmaidens/rip-dvd/issues/13)
   after #12, then [#14](https://github.com/pmaidens/rip-dvd/issues/14) after
   #10 and #13.
4. Encoding: [#15](https://github.com/pmaidens/rip-dvd/issues/15) after #11 and
   #14, then [#16](https://github.com/pmaidens/rip-dvd/issues/16) after #9 and
   #15.
5. Operational safety: [#17](https://github.com/pmaidens/rip-dvd/issues/17)
   after #14 and #16, and [#18](https://github.com/pmaidens/rip-dvd/issues/18)
   after #13 and #16.
6. End-to-end verification: [#19](https://github.com/pmaidens/rip-dvd/issues/19)
   only after #17 and #18.

Issue #19 is the finishing frontier for the current #5 plan. Treat GitHub issue
state and each ticket's **Blocked by** section as authoritative if this list and
the tracker ever diverge.

### Docker Compose deployment

The real-hardware deployment target is a native Linux Docker Engine with the
Docker Compose plugin. Docker Desktop can build and validate the images, but it
does not expose a Linux host optical drive and may ignore Linux block-I/O
scheduling. Stable identity mapping also uses the repository's supported
Node.js 22.23.1 runtime plus host `lsblk` and `udevadm`. Before starting on the
server:

1. Copy `.env.example` to `.env` and set the exact library, bind, and
   trusted-origin values for that host. The `/dev/sr0` and `/dev/sg1` settings
   are backward-compatible single-drive defaults; stable-serial configuration
   below supersedes them at startup.
2. Copy `optical-drives.example.json` to `.local/optical-drives.json`. Replace
   every placeholder with a physical drive's stable serial and choose one as
   `primarySerialNumber`. Identify the numeric host group that can access its
   optical block and SCSI-generic nodes and set `RIP_DVD_OPTICAL_DEVICE_GID` to
   that GID.
3. Create any bind-mounted Media Library, Original Disc Archive, and backup
   directories. The containers run as UID/GID 1000; grant that identity the
   documented read/write access with ownership, a shared group, or an ACL.
4. Keep the database on the Compose-managed `rip-dvd-data` local volume. SQLite
   is not supported on NFS, SMB, or another network filesystem.

The Archive Worker records a versioned storage preflight for DVD Archive
Recovery. Its `linux-rwf-atomic-v1` provider requires per-file kernel atomic-write
support, an aligned protection unit that fits in the bounded undo journal,
durable journal and image synchronization, atomic checkpoint replacement,
directory synchronization, and cross-process writer exclusion. Filesystem type
alone cannot qualify storage. Unproved configurations report
`STORAGE_UNSUPPORTED`, without a claim that the storage is unsafe.
Network storage stays unsupported until a storage provider
demonstrates cross-host exclusion and safe disconnect and reconnect behavior.
Run `rip-dvd readiness` to inspect the retained path-free result and any failed
prerequisite. New-format DVD admission remains closed until the full recovery
and encoding rollout is complete.

The runtime mount and hardware boundary is deliberately narrow:

| Service | SQLite data | Media Library | Original Disc Archive | Optical device |
| --- | --- | --- | --- | --- |
| web | read/write | none | none | none |
| archive worker | read/write | read-only verification | read/write | block device read-only; matching SCSI-generic device for CSS authentication |
| encode worker | read/write | read/write | read-only | none |
| migration | read/write | none | none | none |
| backup | read/write for WAL locking | none | none | none |

The web image contains only the Next.js runtime and its traced dependencies. It
does not contain `lsdvd`, HandBrake, ffmpeg, `sqlite3`, or worker hardware
permissions. The archive-worker image adds `lsdvd`, `lsblk`, a statically linked
`libdvdcss` disc reader, a CSS-enabled `lsdvd` command, `nice`, and `ionice`;
the encode-worker image adds a CSS-enabled HandBrake command, ffmpeg, `nice`,
and `ionice`. The DVD-reading commands use the same pinned `libdvdcss` source
and SCSI-generic compatibility bridge. Both worker images fail startup if their
required CSS runtime is unavailable. The archive-worker image carries that
source archive, its license, and the project bridge source alongside the
binaries.
The HandBrake wrapper also loads a scoped compatibility library that converts
libdvdread's Latin-1 UDF volume label to UTF-8 before HandBrake serializes title
metadata. This prevents accented labels from producing an empty JSON title
list. It changes only the in-memory label; archives and subtitle validation
remain unchanged. Other libdvdread consumers do not load this library.
The `handbrake-dvd-scan-test` Docker target generates a synthetic DVD with audio
and VobSub subtitles and checks ASCII, accented, and maximum-length labels
through HandBrake and the encode worker's scanner. The `validation` target
includes this regression and a short encode checked by the worker's output
validator. Run it alone with
`docker build --file docker/runtime.Dockerfile --target handbrake-dvd-scan-test .`.
The short-lived deployment-tools image owns schema migration and SQLite backup
commands instead of expanding the web image's attack surface.

Use the deployment scripts from the repository root:

```bash
node scripts/deploy.mjs --help
./scripts/update.sh --target REVIEWED_FULL_SHA
./scripts/compose-build.sh
./scripts/compose-migrate.sh
./scripts/compose-start.sh
./scripts/compose-backup.sh
./scripts/compose-stop.sh
```

For routine installed-host updates, use `scripts/deploy.mjs`. It has no LLM
dependency. `plan` checks the host and repository identities, runtime state,
available resources, active disc work, and current health. It then fetches the
configured remote, freezes one full target SHA, checks ancestry, and writes a
bounded review bundle. Fetching changes remote-tracking refs, but planning does
not change `HEAD` or the running services.

Pass a non-secret JSON configuration file to the planner:

```json
{
  "expectedHostname": "installed-hostname",
  "expectedRepositoryRoot": "/opt/rip-dvd",
  "expectedRemoteUrl": "https://github.com/example/rip-dvd.git",
  "branch": "main",
  "upstream": "origin/main",
  "targetRef": "origin/main",
  "healthUrl": "http://127.0.0.1:3000/api/health",
  "readinessUrl": "http://127.0.0.1:3000/api/deployment-readiness",
  "storagePaths": ["/", "/mnt/storage"],
  "expectedDrives": [
    {
      "serialNumber": "physical-drive-serial",
      "applicationId": "stored-optical-drive-id"
    }
  ]
}
```

`expectedDrives` must contain at least one drive, with unique nonempty
`serialNumber` and `applicationId` values. The readiness endpoint ties those
pairs to the application's stored device path and the physical drive reported
inside the Archive Worker. `storagePaths` must include `/`; resource thresholds
must be nonnegative integer byte counts.

Keep `healthUrl` and `readinessUrl` on host loopback HTTP when TLS terminates
at a local reverse proxy. These checks verify the application independently
of the proxy. Verify the canonical HTTPS entry point from an operator device
as well; see [private HTTPS deployment](docs/operations/private-https.md).

The normal command sequence is:

```bash
node scripts/deploy.mjs plan --config /path/to/deployment.json
node scripts/deploy.mjs run --target REVIEWED_FULL_SHA
node scripts/deploy.mjs status
```

`run` starts `apply` in the named GNU Screen session `rip-dvd-update`.
Use `apply` for a foreground run, `review` to read the frozen bounded review
bundle, `verify` for independent checks, and `diagnostics` for the last 200
sanitized runtime log lines and current
resource state. The controller stores its plan, current phase, review bundle,
last result, and rolling 1 MiB sanitized log under the Git path
`rip-dvd-deployment`. A lost SSH session does not stop a Screen run. Reconnect
with `status` or `screen -r rip-dvd-update`.

Active Disc Inspection, Archive Request, Archive Job, or Encode Job work blocks
before `HEAD` changes and is checked again after image builds, immediately
before runtime quiescence. A human can override both checks with
`--allow-active-work`. Risky changes produce `review_required`; after
semantic review, authorize only the frozen SHA with
`--approve-review REVIEWED_FULL_SHA`. The classifier flags migrations,
schema changes without migrations, Compose mounts and devices, required
environment changes, Dockerfiles, lockfiles, deployment and recovery scripts,
and optical-drive identity policy. Git review commands drain their output while
retaining at most 1 MiB per stream, so large diffs do not exhaust a subprocess
capture buffer. Truncated Git inventories or bounded review bundles also require
review rather than failing open. The classifier identifies
review work. It does not prove arbitrary SQL or configuration safe.

Every command ends with one bounded line prefixed
`RIP_DVD_RESULT_JSON=`. Result states distinguish `planned`,
`already_current`, `active_work`, `review_required`, `stale_plan`,
`pre_migration_failure`, `post_migration_failure`,
`verification_failure`, `concurrent_run`, and `success`.

The updater runs from a temporary snapshot of itself. This prevents a pull
that changes `scripts/update.sh` from mixing old and new shell instructions in
one update. The controller calls it with the frozen target. It never fetches or
pulls, and it refuses a short or different commit:

```bash
cd /opt/rip-dvd
./scripts/update.sh --target REVIEWED_FULL_SHA
```

`scripts/compose-build.sh` builds the migration, backup, operator CLI, web,
archive-worker, encode-worker, and notification-worker images one at a time
in that order. `scripts/update.sh`
verifies the pre-migration backup file before changing `HEAD`, fast-forwards
only to the named commit, and leaves the old runtime serving during sequential
builds. `scripts/compose-migrate.sh`
stops the web, archive, encode, and notification runtimes before running
versioned Drizzle
migrations in a one-shot non-root container; if the bounded stop fails, no DDL
is attempted. `scripts/compose-start.sh` refuses implicit rebuilds, uses that
quiescing migration path, and then starts the configured long-running services.
It also rejects a dashboard bind beyond loopback when
`RIP_DVD_WEB_TRUSTED_ORIGIN` still names a loopback origin, before migration or
runtime startup begins. If startup partially fails, it performs another bounded
stop and returns the original startup failure.
Runtime services remain stopped after a failed migration or startup.
Correct the reported configuration, image, or host
error, verify the services are stopped with `docker compose ps`, and rerun
`scripts/compose-start.sh`. `scripts/compose-stop.sh` stops those services
without removing containers, networks, images, or volumes.

Then open <http://localhost:3000>. Compose keeps SQLite in the project-scoped
`rip-dvd-data` local volume. Media and original archives use project-scoped
`rip-dvd-media` and `rip-dvd-originals` named volumes unless host bind paths are
configured. Container restarts and the provided stop/start scripts preserve all
three volumes. Never run `docker compose down --volumes` for this deployment:
that explicitly deletes the durable SQLite volume and the default library
volumes.

#### SQLite backup and restore expectations

Run `scripts/compose-backup.sh` regularly and before every upgrade. It writes a
timestamped mode-0600 database under `RIP_DVD_BACKUP_HOST_PATH` (`./backups` by
default). The non-root maintenance container has database-volume write access
because a WAL reader may need to create or update SQLite's shared-memory lock
file; its command performs only the SQLite online backup API. The snapshot
includes committed WAL state while the app is running and is published only
after `PRAGMA integrity_check` returns `ok`. Copy those backup files to storage
outside the Docker host and periodically test a restore into a disposable
Compose project.

Stop all runtime services before restoring. Never restore by copying only
`rip-dvd.sqlite` over a live database: its `-wal` and `-shm` files are part of
the active state. Preserve the current volume first, verify the selected backup
with `PRAGMA integrity_check`, and use SQLite's `.restore` or `.backup` command
from an offline maintenance container to write a fresh database. Treat the old
database, WAL, and shared-memory files as one recovery set. After replacement,
run `scripts/compose-migrate.sh`, verify integrity again, then use
`scripts/compose-start.sh`. Restore is intentionally not automated because it
is destructive; rehearse the host-specific volume recovery procedure before
depending on it.

For the Disc Catalog switch, run the
[offline cutover rehearsal](docs/operations/offline-catalog-cutover-rehearsal.md)
with matched releases and synthetic copies before the maintenance window.

#### Worker resource priority

The web service retains normal host scheduling. The archive worker defaults to
nice level 10, best-effort I/O priority 7, and `cpu_shares` 512. The encode
worker defaults to nice level 19, idle I/O priority, and `cpu_shares` 128. CPU
shares are relative under contention, not a hard limit. Unsupported `ionice`
requests log a warning and continue with reduced CPU priority.

`compose.linux-priority.yaml` additionally wires `blkio_config.weight` 500 for
archive work and 100 for encode work. Docker fails container startup rather than
ignoring these fields when the cgroup I/O controller is unavailable, so the
portable base does not enable them automatically. After verifying that the
native Linux host's cgroup driver and I/O scheduler expose weight control, set
`RIP_DVD_ENABLE_BLOCK_IO_WEIGHTS=1`; `scripts/compose-start.sh` will include the
override. Leave it disabled on Docker Desktop, rootless Docker, and unsupported
storage drivers. Tune CPU shares and process priorities through `.env`; edit a
reviewed local override if the server needs different block-I/O weights.

The dashboard is unauthenticated except for optional Browser Viewing Rendition
access. Compose binds it to `127.0.0.1` by
default. Archive approval requires both the request `Origin` and `Host` to
match `RIP_DVD_WEB_TRUSTED_ORIGIN`, which defaults to
`http://localhost:<RIP_DVD_WEB_PORT>`; the request URL does not establish
authority. To expose the dashboard on a trusted LAN, explicitly set
`RIP_DVD_WEB_BIND_ADDRESS` to the intended interface address and set
`RIP_DVD_WEB_TRUSTED_ORIGIN` to the exact HTTP(S) origin users open, including
its non-default port. This origin check limits cross-site mutation but is not
access control, so do not expose the service to an untrusted network.

For trusted HTTPS over a private Tailscale network, use host-level Tailscale
Serve and keep the Compose backend on loopback. Follow the
[private HTTPS cutover, verification, and rollback procedure](docs/operations/private-https.md).
Port 3000 continues to serve HTTP internally. An HTTPS browser URL uses the
proxy's port, normally 443, and an exact matching trusted origin. Routine
application updates preserve the host's existing proxy configuration.

The web root is an operations dashboard for Optical Drives, Detected Discs,
Archive Jobs, Encode Jobs, and Original Disc Archives needing catalog review.
It reads the shared SQLite source of truth through the data-access facade and
the non-cacheable `/api/dashboard` HTTP route. After that normal HTTP load, the
browser connects to `/api/dashboard/events` for Server-Sent Events. The Next.js
route periodically reads one coherent dashboard snapshot from SQLite, so
Archive Job and Encode Job progress updates reach the existing drive, disc,
queue, and catalog-review sections without workers owning browser connections.
Slow clients retain at most one queued event and receive the latest state after
catching up. EventSource reconnects automatically after interruptions and each
new connection starts with the current database state. If SSE is unavailable,
the HTTP-loaded dashboard and manual Refresh control continue to work. A fresh
database intentionally shows an empty state in each section until workers or
another facade caller record operations; the web app does not infer catalog
state from library files or process streams.

Original Disc Archives and Encode Jobs have explicit **Verify archive file**
and **Verify output file** actions. A separately paged Filesystem Verification
inventory keeps every known output and archive reachable after it leaves the
bounded operations history or completes catalog review. These actions queue
durable verification runs. The archive worker inspects only the selected
database-recorded path through its library mounts, then stores an accessible,
missing, inaccessible, or unexpected-error result with a verification time in
SQLite. The probe runs in a short-lived helper process with a three-second
deadline and a two-helper admission ceiling, so a stalled mount cannot block
the archive worker or create unbounded work. Media Library root canonicalization
happens inside that bounded explicit helper; opening the shared data-access
facade never touches the Media Library.
The dashboard and SSE snapshots show stored results and normalized, path-free
worker failure reasons without exposing raw diagnostics or paths.
Ordinary dashboard, catalog, and queue reads continue to trust SQLite and never
scan the media or originals libraries implicitly. Verification uses the same
trusted Origin/Host mutation policy as the other dashboard actions and is
exposed at `POST /api/filesystem-verification`; its path-free inventory is read
from `GET /api/filesystem-verification`.

The [replacement Cataloging and Archive Review specification](docs/plans/cataloging-and-archive-review-contracts.md)
describes planned contracts. The operator instructions below describe the
current archive-centric Catalog Review.

The Catalog page defaults to a paged **Needs review** queue; creating the first
selection does not hide a partially cataloged multi-episode disc. Its bounded
**Reviewed** view keeps completed archives reachable, searches disc labels and
mapped Media Item titles, and filters **Reviewed with selections** from
**Archive only**. Each history result includes the reviewed time, outcome, and a
bounded mapped-item summary. **Review catalog** and **Open review** use the same
workbench, with the archived DVD's complete read-only title map beside editable
Media Items and reviewed Disc Selections.
For a new, unmapped archive, Catalog first tries to identify the movie or TV
show automatically. It cleans disc, season, volume, and year markers from the volume
label, searches both movies and TV shows in TMDB, and checks the result against
the DVD title durations. A movie proposal maps the Media Item to HandBrake's
main-feature selector, so the operator never has to choose a DVD title number.
A TV proposal uses a season hint, episode runtimes, disc number, and DVD title
order to name and number the likely episodes. One confirmation creates the
movie mapping or complete episode batch and finishes the review. Catalog stores
the TMDB identity on new movies and TV shows so later discs can reuse edited
local entries without matching their titles again. Menus, short clips, and
unknown extras remain in the Original Disc Archive. The manual workbench
remains available when TMDB is unavailable or the evidence is ambiguous.
Media Items support movie, TV show, season, episode, trailer, and bonus-feature
hierarchies. A Disc Selection maps one Media Item to the DVD main feature, one
DVD title, or an inclusive chapter range within a scanned title. Completing
review with selections requires at least one active selection. A disc with no
selections can instead be explicitly completed as **Archive only**, which leaves
the Catalog Review queue without creating encode work. Either completion records
a separate reviewed time; changing or removing a job-free Disc Selection
reopens only that archive before any new encode can be enqueued. Reviewed
history pages use immutable archive identity, so paging remains stable while an
archive moves back to Needs review.
For a fresh re-archive generation, Catalog Review presents the prior archive's
active Disc Selections as a Re-archive Mapping Proposal beside both archives'
integrity and boundary evidence. The operator can edit fresh DVD title or
chapter coordinates, preview validation, and save the revision-bound proposal
with an invocation key. Incomplete mappings, sources incompatible with the
fresh inspection, and changes to either Catalog Review are reported explicitly.
Saving the proposal creates no Disc Selections and does not move or rewrite any
prior selection or Encode Job provenance. The ordinary mapping and completion
workbench stays hidden for this review; a later, explicit Re-archive Acceptance
adopts the reviewed mappings and changes old-source scheduling policy. That
acceptance can also queue an explicitly reviewed subset of replacement encodes
against the fresh selections. Its preview validates predecessor lineage,
Encoding Profiles, output reservations, and selected versus omitted work.
Unselected historical outputs remain untouched, and replacement publication
retains the prior completed output with its provenance before cutover.
Each archived title exposes Assisted Mapping actions for a movie, bonus
feature, trailer, existing Media Item, chapter range, or other content. The
existing-item action opens the Mapping Proposal directly in **Use existing
Media Item** mode without preselecting a catalog identity. The editable Mapping
Proposal remains next to that title on desktop and follows it on narrow screens;
it preserves the initiating title while making **Create new Media Item** and
**Use existing Media Item** explicit choices. New-item fields, the chosen
existing identity, source coordinates, and an optional Disc Selection label
remain visible before the Disc Selection is saved atomically. Existing-item
search is a separate non-cacheable, bounded, paged full-catalog read. It shows
ancestor context and may label exact or normalized title suggestions, but never
selects or merges a Media Item automatically. The same bounded search exposes
unused Media Items for maintenance. Before a metadata or hierarchy edit, the
workbench reports how many other archives use that shared item; a successful
edit reports **Metadata saved** and does not reopen any Catalog Review. Mapping
mutations instead report **Mapping changed; review required**. DVD main feature
mapping remains a separate archive-level action.
Bulk episode mapping lets an operator select uncovered DVD titles and provide a
required starting episode number. The initial proposal follows DVD title
number, while every Episode name, Episode number, and optional Disc Selection
label remains editable. The operator explicitly creates or searches for and
reuses the TV Show and Season. Submission creates one Episode and one
whole-title Disc Selection per selected title in a single transaction; a
failure leaves the complete proposal visible and creates none of the batch.
Assisted Mapping and the general Media Item editor both require each Season
to belong to a TV Show and each Episode to belong to a Season. Approved Season
numbers are unique within each Show, and approved Episode numbers are unique
within each Season.
New-item titles begin with formatting-only volume-label cleanup: separators
become spaces, whitespace is normalized, and uniformly cased labels receive
conservative title case without removing years, disc identifiers, seasons, or
edition wording.
The facade derives canonical DVD source identities while keeping every Disc
Selection as a distinct catalog identity. Manual mapping, ordinary job-free
source edits, and correction may intentionally create overlapping source
slices, including the same whole title
or exact chapter range for different Media Items. Catalog Review warns about
those overlaps and computes coverage from the source union, so repeated slices
are counted once. Assisted Mapping keeps covered-title proposals unavailable,
keeps the archive-level main-feature action unavailable while an active
main-feature selection exists, and rejects whole-title reuse or intersecting
chapter coordinates transactionally. Migration replaces the
active-source unique index with a non-unique lookup index without rewriting
existing Disc Selections, correction lineage, or Encode Job provenance. Supported upgrades reopen
caller-era scan-dependent or noncanonical
catalogs and fail their active Encode Jobs until paged validation outside the
SQLite writer lock completes again; unsafe jobs cannot be enqueued, requeued,
or claimed. The review editor
keeps ordinary retry history separate from unsafe legacy recovery:

- **Ordinary job-free update.** A Disc Selection without Encode Job history or
  correction lineage is edited in place. Unchanged Media Item, source, and
  label fields are omitted and preserved; explicitly clearing a label sends
  `label: null`. The edit reopens only the affected Original Disc Archive and
  advances its catalog revision.
- **Ordinary retry identity.** A current-valid Disc Selection with any dependent
  Encode Job history, including completed or imported history, cannot be
  repaired or removed. Every job stays attached to that selection; retry or
  re-encode of a terminal row resets the same logical Encode Job.
- **Job-backed correction supersession.** Correcting a current-valid locked
  mapping atomically deactivates it, inserts a new active Disc Selection, and
  records the immutable old-to-new relationship plus an optional operator
  reason. Every historical job remains attached to the original selection with
  its original profile, output, and actual outcome. Queued work is cancelled
  immediately, while running work enters the general cancellation lifecycle;
  completed, failed, and cancelled outcomes stay terminal. Both Catalog Review
  and Encode Jobs display the correction history. After corrected publication,
  Catalog Review shows the original and replacement outcomes and the retained
  prior-output state without exposing its private path. Catalog Review pages the
  archive-wide lineage, so repeated corrections keep every old-to-new mapping
  and operator reason even after the final replacement is removed. A job-free
  replacement in that lineage cannot be rewritten in place: another correction
  creates the next supersession, while removal retains it inactive. The changed
  catalog must be reviewed again before the replacement can encode.
- **Unsafe legacy quarantine.** Only a caller-era mapping that fails current
  canonical or archived-scan validation takes the recovery path. Repair or
  removal deactivates the old Disc Selection rather than deleting it; repair
  creates a new active selection identity, while removal creates none. The
  quarantined mapping and every dependent Encode Job remain as history, and the
  catalog returns to explicit review.
- **Retained completed provenance.** Completed Encode Jobs on a quarantined
  mapping remain terminal, retain their selection, profile, and output
  provenance, and continue to reserve their output paths.
- **Released failed-job reservations.** Failed Encode Jobs on a quarantined
  mapping, including jobs failed by the upgrade guard, are permanently
  ineligible. Only their output-path reservations are released, allowing a
  corrected mapping to enqueue a new logical job and reuse the path.

Job-free mappings can still be removed normally, and every catalog change
reopens explicit review. Archived scan
evidence is immutable, while rediscovery may still refresh observation metadata
such as the volume label. Legacy sidecar import cannot restore review across an
unsafe or newly added mapping, and bounded legacy title evidence remains usable
for explicit title/chapter review. The same-origin, non-cacheable workflow pages
large Disc Selection sets while limiting its principal Media Item hierarchy to
mappings for the visible archive plus their bounded ancestor context. Unmapped
global items stay out of the workbench hierarchy but remain discoverable through
`GET /api/media-items`. A Media Item can be deleted only when it is a leaf with
no active or historical Disc Selection references. Deletion never cascades into
children, Disc Selections, or Encode Jobs, and unavailable reasons contain only
bounded catalog counts rather than filesystem paths. Removing a mistaken
job-free Assisted Mapping's selections therefore allows its unused leaves to be
deleted explicitly from the bottom up. Media Item mutations cap parent-child
chains at 32 levels without limiting siblings or the total Media Item count, and
reads fail closed instead of presenting a truncated chain. The review workflow
is exposed at `GET`/`POST /api/catalog-reviews/:archiveId`.

Every `GET /api/catalog-reviews/:archiveId` read uses independent, stable
archive-scoped pages: `selectionOffset` traverses up to 100 active Disc
Selections ordered by creation time and identity, `correctionOffset` traverses
up to 100 supersessions ordered by correction time and superseded identity, and
`correctionJobOffset` traverses up to 100 correction-associated predecessor
jobs ordered by immutable predecessor creation time and identity, regardless of
whether a replacement is scheduled later. `correctionOutputOffset`
traverses up to 100 path-free Retained Encode output summaries ordered by
retention time and identity. Each correction-job entry contains one predecessor
and at most one replacement, so that nested response is capped at 200 job
summaries and no pair is split across pages. Declining replacement encoding does
not remove the predecessor outcome from history. The consistent web facade projects
only job identities and statuses for those summaries, so private output paths
and worker claim details never cross that boundary. Retained-output retries
remain individually reachable on their own page. Each page uses a one-row
lookahead internally; selection and ancestor ID lookups run in batches of 100.
Missing offsets mean zero, while duplicate, negative, fractional, unsafe, oversized, or
unknown query parameters fail with `400`. Responses always use
`Cache-Control: no-store`.

Review Coverage is independent of those visible pages. One bounded facade
aggregate derives the title map from the archive's immutable Detected Disc scan,
considers every active Disc Selection, and returns one summary row plus at most
one interval-union row for each of that scan's maximum 512 titles. The request
therefore never accumulates the archive's selections or correction-linked jobs
in memory, and the consistent read snapshot performs a fixed set of
bounded-result queries regardless of history size. Replacement plans and active
Encoding Profiles retain their separate existing 100-row pages through
`replacementOffset` and `replacementProfileOffset`.

To use host libraries instead, set `RIP_DVD_MEDIA_LIBRARY_HOST_PATH` and
`RIP_DVD_ORIGINALS_LIBRARY_HOST_PATH`. On native Linux, create new bind-source
directories with ownership that matches the container user before starting
Compose:

```bash
sudo install -d -o 1000 -g 1000 -m 0775 .local/media .local/originals
```

Existing library directories should keep their intended ownership; grant UID
1000 write access through their owner, group, or ACL rather than changing them
blindly. The web runtime has no library mounts. The archive worker reads media
and writes originals, the encode worker reads originals and writes media, and
the operator CLI mounts both libraries read-only.

After building the worker images, exercise their configured image commands and
output mounts as the non-root user with fresh named-volume and bind-mount
Compose projects:

```bash
pnpm test:compose-workers
```

The default `all` mode first checks project-scoped named volumes, then creates
fresh temporary host directories, initializes only those directories to
UID/GID 1000, and checks native-Linux-style bind writes. Run
`sh scripts/smoke-compose-workers.sh named` or replace `named` with `bind` to
exercise one mode directly. Each mode adds collision-resistant entropy to its
project name, including when `COMPOSE_PROJECT_NAME` supplies a readable base,
and refuses to run when Docker already contains resources for the resolved
name. The preflight checks both Compose labels and exact derived resource names
before creating anything.
The smoke command removes only its short-lived write-probe containers and
deliberately retains the worker containers, uniquely named volumes, and
temporary bind directories for non-destructive inspection.

The archive worker image includes `lsblk`, `lsdvd`, and HandBrake for bounded
DVD salvage validation; the encode worker image includes CSS-enabled HandBrake,
ffmpeg, and ffprobe.
The archive worker discovers Linux block devices
reported as optical drives, records attached/missing and last-seen state in
SQLite, and scans DVDs only in enabled drives. The configured
`RIP_DVD_ARCHIVE_DEVICE_PATH` receives the enabled default when its physical
drive is first proven, including when a configured device alias appears after
the canonical drive. Other new drives are recorded disabled so attaching
temporary hardware does not silently change scanning behavior. A matching
nonempty serial is authoritative continuity evidence even when vendor or model
text changes. Without matching serial proof, a stable hardware identity change
at an existing device path resets the replacement to disabled rather than
inheriting the previous drive's authorization. Retargeting a configured alias
to a different canonical device path consumes the configured default. A new or
identity-changed target is disabled, while an existing identity-stable target
keeps its current enabled/disabled authorization. A drive that disappears may
keep authorization only when the same serial proves continuity when it returns;
uncertain same-path hardware fails closed. When a nonempty stable serial moves
from one `/dev/srN` path to another, reconciliation updates the existing Optical
Drive record rather than creating a new logical drive, preserving its ID and
explicit enabled/disabled authorization. A duplicate observed or stored serial
is ambiguous and aborts reconciliation before persistence.

Compose passes `RIP_DVD_ARCHIVE_DEVICE_PATH` through to the archive worker at
the same container path with read-only device permission. It defaults to
`/dev/sr0`; set the variable to another `/dev/...` path when that is the primary
drive. CSS authentication also requires the matching SCSI-generic node. Set
`RIP_DVD_ARCHIVE_CSS_DEVICE_PATH` (default `/dev/sg1`) to the entry listed in
`/sys/class/block/sr0/device/scsi_generic`. Compose grants that node read-only
device permission; Linux permits the CSS REPORT KEY and SEND KEY authentication
commands without opening access to media-write commands. Compose adds only
`RIP_DVD_OPTICAL_DEVICE_GID` (numeric GID 24 by default) to the non-root archive
user, so set it to the host group that can access both device nodes (often the
`cdrom` group).

For durable mapping, configure hardware identities locally and generate the
automatic Compose override:

```bash
mkdir -p .local
cp optical-drives.example.json .local/optical-drives.json
$EDITOR .local/optical-drives.json
node scripts/optical-drive-mapping.mjs
```

The resolver uses `lsblk` and `udevadm` to identify optical block devices and
the block device's own sysfs `scsi_generic` directory to pair `/dev/srN` with
its actual `/dev/sgN`; numeric suffixes are never assumed to correspond. It
excludes QEMU virtual CD-ROMs and all non-optical block devices, then selects
only the configured stable serials. Serial-less hardware cannot be admitted by
this automatic mapping because its identity cannot be proven.

Generation is deterministic and atomic. Every configured serial must match
exactly one physical optical device and every block device must have exactly
one sysfs SCSI-generic sibling. On missing or ambiguous evidence the command
fails before renaming, leaving an existing working `compose.override.yaml`
unchanged. The generated Compose `!override` list replaces stale mappings,
maps only each selected block/generic pair, and grants read-only device access;
it never exposes all of `/dev`. `scripts/compose-start.sh` reruns the resolver
automatically whenever `.local/optical-drives.json` exists, so the normal
`scripts/update.sh` path refreshes mappings after Linux renumbering before
migration or service restart. `compose.hardware.example.yaml` documents the
generated shape for review.

The repository owns this generic resolver, example schema, reconciliation
policy, and startup integration. Real serials, hypervisor passthrough targets,
host aliases, udev rule instances, the generated override, and service
activation are host-local configuration and must not be committed. The archive
worker can discover and use each explicitly mapped drive while the web and
encode containers retain no device access. This worker does not eject media.

The worker checks for completed current Disc Inspections that match pending
Archive Requests at the configured poll interval capped at five seconds. An
empty drive is a normal state. A settling Disc Inspection holds a renewable
claim from the first observed media generation while it waits for readiness
observations, then carries that claim into metadata reading. Invalid or
unavailable capacity is settling evidence but never advances readiness. Three
consecutive matching observations spanning five seconds are required, and the
attempt records `drive_not_ready` through normal retry handling if the proof is
not complete within 30 seconds. Concurrent polls cannot advance the same
Optical Drive. Expired settling recovery records the prior attempt as
interrupted and restarts the bound and full quiet-window proof on the same
insertion. A long-running inspection or
archive holds only its own drive and one configured concurrency slot, so idle
capacity continues polling other drives. Scanner failures are logged per drive
without hiding other drives. Eligible completed inspections are considered in
Archive Request priority order before a configured concurrency slot starts
work. Native copy capacity matches that worker concurrency, while device-inode
locks and durable job fences prevent overlapping work for the same drive or
stale attempt. A failed discovery does not mark every known drive missing.
Successful DVD
Disc Inspections use the packaged `rip-dvd-lsdvd` command so they can read
metadata from CSS-protected media through the bridge-patched `libdvdcss`
runtime. Successful scans store title numbers, durations, chapter counts,
bounded per-stream language/format/channel/source-ID metadata, and a
deterministic metadata fingerprint over the volume label, complete title map,
and declared disc size. Inspection does not read every raw-disc byte. The
archive copy authenticates through `libdvdcss` but deliberately reads without
its decrypt flag, so CSS-protected discs remain byte-identical to the archived
ISO. On SCSI-generic VM passthrough,
a small compatibility bridge sends libdvdcss's CSS authentication exchanges
through the block device's mapped SCSI-generic sibling while all sector reads
stay on the read-only block device. Before trusting a cached scan and
again after a new scan, the worker opens the device read-only and nonblocking.
That open actively asks Linux's optical driver to observe media events before
the worker reads the resulting sysfs generation. A generation change fails the
scan closed so one disc's title map cannot be bound to another disc's
fingerprint. If active generation observation is unavailable, that drive's scan
also fails closed and retries on a later poll. The potentially blocking open is
isolated in a bounded helper process. Timeout or shutdown requests cancellation,
kills and detaches the helper, and retains its per-drive single-flight tombstone
until the child process is confirmed closed. Later polls reuse that tombstone;
capacity is recovered and a fresh retry is admitted only after confirmed close.
Raw-disc copy work uses the same bounded helper-process lifecycle, so a
kernel-blocked device operation cannot keep the archive worker alive. Copy
progress is streamed as bounded byte counts; process capacity remains occupied
until the child is confirmed closed.
Reads are shell-free, size-capped, incremental, timed out, and
cancellation-aware. The archive copy is the workflow's only complete sequential
read of the physical disc.
One durable Disc Inspection represents the current insertion and owns metadata
findings, settling evidence, retries, and terminal inspection outcome. It is
resumed while readiness evidence remains provisional; generation churn during
settling or its retries resets proof without creating another insertion record.
After settlement, Optical Drive identity and Linux media-generation evidence
fence the insertion. A restarted worker keeps that inspection but must collect
a new complete quiet-window proof before running `lsdvd`. Shutdown and
cancellation abort settlement waits and readiness probes through the worker's
shared signal. The dashboard nests its indeterminate metadata phase, retry
state, and safe failure reason under the Optical Drive. Determinate byte
progress belongs to the later Archive Job copy.
Manual inspection retry is durable intent: the route leaves the inspection
failed until the worker independently observes the drive again. Matching
readiness evidence reopens the same inspection, resets its consecutive failure
budget, and requires a fresh bounded settling proof; removed media does not
consume that retry.

Requesting preservation atomically marks a scanned disc approved and creates a
pending Archive Request, not an Archive Job. A completed current inspection is
reused without rehashing. Only when it matches a pending request does the worker
atomically create a claimed running Archive Job attempt, then copy through a bounded
hidden partial path, and publish the fingerprint-named ISO and its Original Disc
Archive record after the source identity is rechecked and the image has the
declared complete size. The image is not reread for post-copy hashing.
Progress and terminal state are written to SQLite and reach the dashboard over
SSE. Failed attempts move their request to `needs_attention`; manual retry
returns the request to `pending` and the next execution creates another Archive
Job attempt. Cooperative cancellation stops the external copy, records the
attempt `aborted`, and records the request `cancelled`. Failed or interrupted
ordinary initial copies are moved to a `.failed` recovery path. A
reader-confirmed out-of-range boundary instead retains only its synchronized,
sector-aligned valid prefix as request-owned rescue evidence. The reader marks
a boundary candidate proven only after it fills the readable part of the
crossing chunk, rereads and matches the preceding sector, and receives two
normalized out-of-range completions at the candidate LBA. The worker rechecks
the claim, cancellation state, Optical Drive, media generation, and source
identity before and after each probe. A conflicting or interrupted probe keeps
the evidence unproven and the Archive Request retryable. The rescue map remains
noncanonical until source identity and media generation pass the final
retention fence; an interrupted or rejected staging transaction cannot be
resumed as valid. A complete DVD image with unreadable sectors similarly
becomes a durable, request-owned rescue image and bounded recovery map. A retry
reads only the unresolved sectors, restores zeros for sectors that remain
unreadable, and atomically replaces the map after the image is synced. The same
Archive Request may resume that map through another authorized Optical Drive
only when the DVD metadata fingerprint and declared byte count match. The
original Archive Request retains ownership while each Optical Drive adds its
own Archive Job attempt; an ownership or disc-identity mismatch leaves the
existing rescue workspace untouched. The worker holds a fingerprint-scoped
filesystem lock and
renews the current Archive Job claim before rescue recovery, mutation, and
publication, so an expired attempt cannot overlap a successor that targets the
same archive path. Rescue progress is
throttled, and the workspace is removed only after catalog publication.
Publication rollback remains under that fingerprint lock and quarantines only
the exact filesystem inode published by the failed attempt. A later live
Archive Request that finds an unowned fingerprint-named orphan quarantines and
recopies it instead of recording historical `unknown` integrity evidence.
Older attempts remain grouped in Archive Job history. Before
retrying, the worker examines at most 4,096 entries in the canonical originals
directory for exact same-fingerprint attempt-unique partials, fails closed if
discovery or inode ownership is ambiguous, and quarantines every inactive match
before starting a new copy.
The copy launcher acquires that same device-inode lock before asking data access
to renew the current claim and recheck cancellation. The native reader cannot
open the optical device or create its partial until that under-lock
authorization succeeds, so a stale worker cannot restart external work after
recovery finalizes cancellation.

A fingerprint already stored by an Original Disc Archive, or recorded as a
current content-ID alias for its legacy fingerprint, is shown as **Already
archived**. Matching nonterminal Archive Requests are fulfilled by that
provenance and no duplicate execution attempt starts.

The dashboard's HTTP snapshot carries review details. One-second SSE activity
events retain up to 100 Detected Discs identified by current Disc Inspections.
Archive Jobs are filtered to those inserted discs before the active and
20-record terminal-history bounds are applied, then expanded to include related
attempts for the same Archive Requests across other Optical Drives. Attempt
history exposes Optical Drive display names but not device paths. Events
include every present or enabled Optical Drive plus at most 20 disabled
missing-history drives and carry no title maps. Bounded relationship rows
preserve labels. The browser
merges unchanged summaries into its cache and reloads HTTP details when a disc
is first observed or rescanned.

## SQLite Catalog and Queues

`@rip-dvd/data-access` is the shared persistence boundary for the web app and
workers. It applies versioned Drizzle migrations when it opens the configured
SQLite file, enables foreign keys, WAL journaling, a 5000 ms busy timeout, and
normal WAL synchronization. Compose stores `/data/rip-dvd.sqlite` in the
persistent `rip-dvd-data` volume.

The facade exposes catalog operations, Disc Inspections, Archive Requests,
attempt-only Archive Jobs, and the Encode Job queue without exposing Drizzle or
a general transaction API to callers. Request creation owns operator intent;
inspection ownership and job execution use separate lease tokens. The atomic
Archive Job start statement rechecks the completed current inspection, pending
request, approval, enabled/present drive state, and absence of an Original Disc
Archive with the same fingerprint before returning preservation work. It
permits only one running Archive Job for a fingerprint across all Optical
Drives and only one running job on each physical drive. Approval freezes the
reviewed Disc Kind and scan data until approval is revoked. A fingerprint has
one Disc Kind across Optical Drives. Archive publication creates provenance,
marks every observation archived, and records terminal job success in one
transaction. Later rediscovery matches archived
fingerprints across Optical Drives, marks the new observation archived, and
rejects a contradictory Disc Kind.
Legacy DVD imports retain their historical fingerprints and record the current
raw-disc content identity as a compatibility alias. An upgraded catalog whose
alias table has not yet been populated fails current-identity approval, claim,
and publication closed for every unaliased legacy DVD, including records whose
stored size is unknown. A size-bearing detection or publication reconciles
legacy archive files in bounded batches, prioritizing matching sizes. A safe
regular archive with an unknown size is measured and backfilled before hashing;
an archive whose identity cannot be proven requires operator remediation.
Publication rechecks the barrier transactionally before it can create new
provenance.
A worker must let the claim commit and only then start the DVD reader, `lsdvd`,
`HandBrakeCLI`, or any other external process. External process execution must
never occur inside a database transaction.

Claims carry unique attempt tokens, and all running mutations use the job ID,
running state, and token as a compare-and-set guard. Progress reports share a
coalescing policy: persist the first value, then write after one second or a
five-point change, while completion always stores 100% and failure stores the
latest pending value. First-run migrations are serialized with a short-lived
lock beside the database so simultaneous service startup cannot apply the same
migration twice.

Archive claims also carry a bounded one-minute lease. The owning worker renews
it with the same attempt-token compare-and-set guard while copying. Each poll
recovers at most 100 ordinary expired claims into visible failed jobs that must
be explicitly retried. Expired cancellations use a separately bounded,
cursor-rotated recovery pass: they remain pending until cross-process device and
partial ownership checks prove external work inactive; the worker holds the
same device-inode exclusion through the fenced transition that records an
aborted job and cancelled request. Recovery acquires `flock` on the exact
inherited descriptor and retains that descriptor through the synchronous
transition, so acquisition-helper exit cannot silently release the exclusion.
Lock acquisition itself has a bounded deadline. If its helper does not close
after cancellation, the worker destroys and unreferences its handles and
returns the poll; any still-live inherited device descriptor remains visible to
the same-UID `/proc` proof, so later recovery continues to fail closed.
A stale worker cannot renew,
report, fail, or publish a recovered attempt. A timed-out or cancelled DVD read returns control
at its deadline, kills and detaches the child, and retains a device/output
tombstone until the operating system reports the child closed. While that
tombstone remains, retries are rejected and the live partial path is neither
renamed nor quarantined. Across direct worker replacement, the worker also
fails closed while a same-service-UID process still holds the configured device
inode, and each new DVD reader holds a nonblocking exclusive lock on that opened
device inode. Device ownership therefore remains independent of the archive
fingerprint and originals-library root. Publication syncs the copied inode and parent
directory; recovery of an already-complete verified ISO likewise syncs the
final file and then its parent before SQLite can record completion.

DVD title and chapter coordinates in Disc Selections must be positive safe
integers. The facade validates that contract and the SQLite migration also
requires integer storage so direct SQL cannot persist fractional coordinates.
Encoding Profile versions follow the same positive-safe-integer facade contract
and integer-storage database constraint.

The canonical catalog terms are:

- **Optical Drive**: configured or discovered disc-reading hardware.
- **Detected Disc**: a fingerprinted disc observed in an Optical Drive.
- **Original Disc Archive**: the preserved source content, initially a DVD ISO.
- **Media Item**: catalog meaning such as a movie, show, episode, trailer, or
  bonus feature; Media Items may form parent-child hierarchies.
- **Disc Selection**: an explicit source slice from an Original Disc Archive
  mapped to a Media Item.
- **Encoding Profile**: immutable versioned encoding settings within a media
  domain.
- **Disc Inspection**: one insertion-scoped metadata and content examination.
- **Archive Request**: durable preservation intent with waiting, attention,
  cancellation, and fulfillment state.
- **Archive Job**: one started preservation attempt with running, completed,
  failed, or aborted status.
- **Encode Job**: queued encoding work with queued, running, completed, and
  failed status, plus Cancelled as a distinct terminal outcome.

### Encoding Profiles

Open Settings > Encoding Profiles, or follow Manage Encoding Profiles from
Encoding, to manage DVD video profiles. The section is directly addressable at
`/settings#encoding-profiles`, including after refresh and with browser Back and
Forward. Notifications and Encoding Profiles load independently and each offers
its own retry controls when a request fails.

Return to Encoding through primary navigation to queue new Encode Jobs with
the current active profile choices. Current jobs and Queue new jobs remain in
Encoding. Switching between those tabs retains the in-memory worklist, while
full page navigation may discard a draft.

Each logical profile starts at version 1 with immutable HandBrake preset and MKV
container settings. Creating a new version inserts the next sequential version
without changing older records, so existing Encode Jobs retain the exact
settings identity they referenced.

One version per media-domain/profile-key pair can be active at a time. New
profiles are active, new versions start inactive, activating a version
atomically deactivates its sibling version, and the active version may be
deactivated without selecting a replacement. The web API exposes the same
workflow at `GET`, `POST`, and `PATCH /api/encoding-profiles`; it is fixed to
the `dvd_video` media domain. Data-access methods scope version and activation
commands to an explicit media domain.

The operator CLI covers these DVD video profile workflows:

```bash
rip-dvd list-encoding-profiles
rip-dvd create-encoding-profile --key <mutation-key> \
  --profile-key dvd-example --display-name "DVD example" --preset "Fast 480p30"
rip-dvd version-encoding-profile --key <mutation-key> \
  --source-profile-id <profile-id> --preset "HQ 480p30 Surround"
rip-dvd preview-encoding-profile-state --id <profile-id> --active true
rip-dvd activate-encoding-profile --key <mutation-key> \
  --id <profile-id> --revision <preview-revision> --acknowledge
rip-dvd preview-encoding-profile-state --id <profile-id> --active false
rip-dvd deactivate-encoding-profile --key <mutation-key> \
  --id <profile-id> --revision <preview-revision> --acknowledge
```

Use a fresh mutation key for each requested change. Reuse that key with the
same inputs after a lost response to recover the original result. Reusing it
for another operation or changed inputs returns `MUTATION_KEY_CONFLICT`.
Listing includes every DVD video version, its settings, timestamps, and new
Encode Job eligibility. A state preview identifies the current active version
and whether activation replaces it. The revision is tied to the target,
requested state, and current versions. If another change occurs after preview,
the state command returns `STALE_PROFILE_PREVIEW`; preview again and use a new
mutation key. The web controls use the same mutation and preview rules.
For API callers, `POST` accepts `mutationKey` with either `key`, `displayName`,
and `settings`, or `sourceProfileId` and `settings`. `GET` with
`preview-profile-id` and `is-active` returns a state preview. `PATCH` requires
`mutationKey`, `id`, `isActive`, `expectedRevision`, and `acknowledge: true`.

### Queue Encode Jobs

The Encoding worklist lists current playback bindings from completed Disc
Catalog revisions alongside active DVD video Encoding Profile versions. Choose
a binding and profile, then confirm an absolute final `.mkv` path inside
`RIP_DVD_MEDIA_LIBRARY_PATH`. The binding must resolve to an unambiguous active
Disc Selection for the reviewed content. Admission for
`dvd-recovery-evidence-v1` remains closed. Queueing the same eligible source
and profile version again returns the existing logical Encode Job. The same
mutation key and inputs recover the original result after a lost response. Use
an explicit requeue to retry a terminal job. The Encode Jobs dashboard exposes
Cancel queued encode for work that has
not started and Request cancellation for running HandBrake work. A running
request is stored and displayed as Cancellation requested until the worker has
stopped the process and quarantined its attempt partial. The dashboard receives
both states through its existing live event stream. Cancellation and completion
compare the running attempt token and status so only one outcome can win, and a
stale attempt cannot publish afterward. Cancelled is rendered separately from
Failed. Cancellation retains the job as history and releases an ordinary job's
output reservation. The worker holds a recoverable per-output OS lock before
any startup cleanup or final inspection and through HandBrake closure and
publication. After a worker restart, an expired cancellation remains nonterminal
until recovery owns that same lock and Linux process and open-inode inspection
confirms the prior HandBrake output is inactive; cleanup and ownership release
then proceed through the same token-fenced cancellation transition.
A cancelled re-encode keeps the reservation when it protects an existing final.
The dashboard exposes explicit requeue actions for eligible cancelled, failed,
and completed jobs. Requeue requires a current binding and completed revision
for the job's original Disc Selection. The preview reports those identities,
the applicable source decision, and blockers. An explicit
requeue of a completed job, or of a failed replacement that still owns its prior
final, keeps its authoritative output path and path reservation. Keyed web and
CLI requeues reject a different path for these jobs and require a current
replacement preview plus explicit acknowledgement. Unkeyed internal recovery
calls retain the authoritative path if a caller supplies another path. A failed
job without a retained output may move to the requested path. Repeated
submissions also leave queued and running rows unchanged.

When a Disc Selection Correction affects existing Encode Jobs, the Catalog
Review completion panel lists those jobs and proposes each prior Encoding
Profile and final output path. Replacement encoding is explicit per job:
leaving every choice unchecked completes the review without replacements,
while selected jobs may retain or override either proposal. One catalog
revision transaction queues at most 100 selected replacements, completes the
review, records every predecessor link, and transfers any same-path
reservation. Paged choices remain reachable, but the workbench requires an
operator to keep that one-review selection within the displayed atomic limit.
Replacement jobs display `Waiting for previous encode to stop` until the
predecessor is safely completed, failed, or cancelled with cleanup and
publication fences clear, then become claimable through the live dashboard
event stream. Completed predecessors and
failed/cancelled predecessors that retain a prior final give same-path
successors replacement authority; failed predecessors without a retained final
do not. This workflow
releases a failed non-retained predecessor's obsolete reservation at review
completion, or after any fenced cleanup later finishes. Cancelling a queued
same-path corrected successor retains the transferred reservation so the path
cannot be claimed while its predecessor stops or protects a final. Corrected
jobs are admitted after those safety conditions are durable. While a corrected
encode runs, the prior final remains at its canonical path. Failure,
cancellation, interruption, or stale publication authority leaves it untouched.
Successful publication atomically replaces the canonical final and records the
displaced inode and private quarantine path as durable retained-output
provenance. That output is cleanup-eligible, but this workflow does not delete
or expire it and exposes no cleanup mutation.

The queue reserves each final output path for one logical job and keeps the
database uniqueness constraint on Disc Selection plus Encoding Profile version
for ordinary initial jobs. Corrected lineage may retain multiple same-profile
jobs for one active selection, with one distinct successor per predecessor.
The dashboard shows the referenced profile version with queued, running,
cancellation-requested, completed, failed, and cancelled state.
`GET /api/encode-jobs` defaults to the `not_encoded` history group. Use
`historyGroup=re_encode` for bindings with finalized Encode history. The route
returns exact page-independent counts for both groups. Use `selectionOffset`
to page through up to 100 eligible bindings at a time. Each row includes
`bindingId` and `completedRevisionId`.
An optional single `query` searches the complete chosen group before paging by
the normalized displayed Media Item title, year, and DVD source description.
The trimmed query is limited to 256 characters and must contain a letter or
number; empty, repeated, overlong, and punctuation-only query parameters return
HTTP 400. Group counts remain unfiltered, while `page.total` reports matches for
the active query. Not-encoded results are ordered by newest catalog review.
Re-encode results are ordered by normalized Media Item title and year. Both
groups use the source Disc Selection identity to break ties before paging.
Bindings that share a Disc Selection are ordered by binding ID.
`encodingProfileId` adds the matching ordinary logical job for each binding,
while prior completion metadata identifies a finalized job and its Encoding
Profile version. Active DVD video Encoding Profile versions page
independently in batches of 100 with `profileOffset`. The `page` and
`profilePage` metadata keep every option in both history groups reachable
without an unbounded response. To resolve specific bindings, send
`encodingProfileId` and up to 100 pairs of `resolveBindingId` and
`resolveCompletedRevisionId`. The nth binding goes with the nth revision.
`resolvedBindings` preserves the submitted order and repetitions and reports
current readiness for each pair. Resolution uses its own request without
queue filters.

`POST /api/encode-jobs` queues or returns the logical job. Supply `mutationKey`,
`bindingId`, `completedRevisionId`, `encodingProfileId`, and `outputPath`.
Include `expectedSourceDecision` when the current binding reports one. An
unknown enqueue target returns HTTP 404. To
preview a requeue, send `PATCH /api/encode-jobs` with
`action: "preview_requeue"` and `encodeJobId`. Include both `bindingId` and
`completedRevisionId` to preview a specific current binding for the job.
Submit `action: "requeue"` with
the job ID, mutation key, current pair, and applicable source decision. When
the preview requires replacement acknowledgement, include its `revision` as
`expectedRevision` and set `acknowledgeReplacement` to `true`. A stale pair or
source decision returns HTTP 409 with current facts and blockers. Send
`action: "cancel"` with the job ID and mutation key to cancel queued work or
request safe cancellation of running work. Mutations require the same trusted
Origin and Host checks as archive approval.

The encode worker atomically claims up to
`RIP_DVD_ENCODE_WORKER_CONCURRENCY` queued jobs, resolves each job's immutable
Original Disc Archive, Disc Selection, and Encoding Profile version, and runs
`HandBrakeCLI` through the CSS-enabled launcher at the lowest configured process
and I/O priority. This is required because the byte-identical archived ISO may
still contain CSS-encrypted sectors. Main-feature, DVD-title, and
chapter-bounded selections map to HandBrake's documented source options. Each
slot claims its next job as soon as its prior encode settles.
Encode claims have a renewable one-minute lease; every poll recovers a bounded
batch of expired claims into visible failed jobs for explicit retry. HandBrake
scanning, preview, and encoding progress—including percent and ETA—is written
to SQLite and appears through the existing dashboard SSE stream.

Each attempt writes to a hidden claim-scoped partial file. After HandBrake
closes it, ffprobe must identify the video codec, profile, pixel format, and
first packet. The first video packet may begin at most five seconds after the
first audio packet (or timestamp zero when no audio packet exists), and ffmpeg
must decode at least one video frame from the first five seconds. A failed
check moves the partial to a collision-resistant `.failed` path, fails the job,
and never exposes the file in the library. Only a validated, synced regular
output records its exact path and claim token with an explicit durable
publication-pending marker. An initial output is hard-linked into its absent
final path without overwrite behavior. A re-encode retains the known-good
inode at its claim-scoped recovery path, hard-links the replacement at a hidden
claim-scoped publication path, then atomically renames that link over the
still-visible final.
Before creating those files, every newly created output-directory entry is
synced from its existing parent down through the leaf directory.
The partial hard link remains until the directory and completed job are durable;
only then is that link removed and its cleanup acknowledged. After a process
crash, the next poll compares the retained final and partial inodes and completes
the matching publication instead of stranding a visible final behind a failed
job. Before filesystem mutation, the publisher persists a claim-scoped
mutation token and holds a process-scoped filesystem lock. Lease recovery and
legacy cutover respect that token; a live paused owner remains authoritative,
while a dead owner's released lock lets reconciliation recover the durable
provenance. Immediately before retaining a known-good final and staging its
atomic replacement, the publisher renews its SQLite claim and persists this
fence, so the commit-to-mutation gap cannot publish stale work.
A publisher must also atomically revoke its current SQLite publication authority
before any failure rollback; an expired publisher leaves the final and durable
provenance for reconciliation. Revoked-publication rollback acquires a
recoverable cleanup lease after re-statting the final and immediately before its
atomic rename, so a stale reconciler cannot move a later accepted retry. Its
claim-derived quarantine path is reconstructible from durable provenance, so a
process killed after the rename can restore an external final moved in the
post-stat syscall gap. Legacy
deterministic partials and ordinary failed attempts are moved with one atomic rename to
collision-resistant `.failed` paths. A timed-out child keeps ownership of its
partial until this worker observes that HandBrake closed it. Expired claims
persist their exact output path and claim
token as cleanup work before becoming retryable; both requeue and reclaim stay
blocked until that partial is reconciled or quarantined. A different worker
cannot trust the expired process's in-memory child registry, so it uses the same
atomic quarantine; any still-open writer remains attached to the quarantined
inode while the next claim receives a distinct partial path.

Re-encoding keeps the prior final visible until the replacement is complete,
durably stages it at a collision-free `.failed` recovery hard link, and
atomically exchanges a claim-scoped replacement link with the public final.
The displaced inode is retained and its post-recovery-link content snapshot is
validated before the cutover is accepted. The in-process native exchange is
treated as an unconditional swap, not compare-exchange: both endpoints are
validated afterward, and a raced public inode is repeatedly restored until a
stable compensating swap is observed. Indeterminate results retain durable
publication provenance. Filesystem staging and identity checks run outside
SQLite writer transactions. Short transactions persist and authenticate the
mutation token around those checks. Completion retains that provenance and the
worker partial through a post-commit identity check; a final changed across the
commit boundary restores the nonaccepted job state for reconciliation instead
of unlinking the worker output. The provisional completed row carries a durable
completion-pending marker, so restart cleanup converts a mismatched tentative
success back to a retryable failure before clearing provenance. A stalled media
mount therefore cannot
monopolize SQLite, while a mismatch still leaves durable recovery authority.
Its claim-scoped recovery path lets crash recovery restore the prior final when
publication did not complete, and any failure after replacement
publication quarantines the replacement and restores that prior final. Only a
completed job first grants replacement ownership, and terminal requeue retains
that job's authoritative output path while replacement ownership survives. Its
filesystem identity is retained through a failed attempt and verified on retry,
while remaining stable across the worker's own rename and hard-link restoration;
a changed final revokes replacement authority. Ordinary failed retries moved to
a new path leave any existing final untouched.
If a new final path appears during an encode, it is also left untouched and the
new partial is quarantined.
For a corrected successor, finalization also records the predecessor,
replacement, displaced-output filesystem identity, private retained path, and
retention time before clearing replacement authority. Re-encoding that same
successor appends provenance for the newly displaced final without overwriting
the original correction record. Recovery performs the same durable finalization
after a crash. Only retention state and cleanup
eligibility reach Catalog and Encoding responses; the private path remains
worker-side. No automatic deletion, expiry, cleanup action, or metadata-only
rename is provided.

Visit `/health` for the visible service/database status or `/api/health` for
the machine-readable health response. Validate schema history with
`pnpm db:check`; the normal `pnpm check` command runs the facade integration
tests against isolated SQLite files.

## Project Layout

- `rip-dvd`: executable command wrapper
- `rip_dvd/core.py`: typed data structures and pure parsing/planning logic
- `rip_dvd/external.py`: subprocess, DVD scanning, ffmpeg lookup, and TMDb boundaries
- `rip_dvd/cli.py`: command-line workflow and user interaction
- `rip_dvd/output.py`: logging and prompts
- `tests/test_core.py`: unit tests for the pure logic
- `tests/test_cli.py`: archive and encode queue workflow regression tests
- `apps/web`: Next.js web control plane
- `apps/archive-worker`: archive-worker process entry point
- `apps/encode-worker`: encode-worker process entry point
- `apps/notification-worker`: durable browser push dispatcher and automatic Disc Identification runner
- `packages/config`: shared runtime environment loader
- `packages/data-access`: Drizzle schema, versioned migrations, and domain-level SQLite facade
- `packages/worker-runtime`: shared worker heartbeat and signal lifecycle
- `docker/runtime.Dockerfile`: shared multi-target definition for role-specific images
- `compose.yaml`: local four-service deployment

Open Settings > Notifications in the web interface for browser push controls
and recent deliveries. Browser push setup, opt-in and JSON CLI administration are described in
[Browser notifications](docs/notifications.md).

### Encode Output browser playback

Browser Viewing Renditions remain disabled by default. After the required media,
browser, build and installed-CLI gates pass, an operator can opt in with
`RIP_DVD_BROWSER_RENDITIONS_ENABLED=true` and configure a private
`RIP_DVD_BROWSER_RENDITIONS_PASSWORD` for the web service. Use HTTPS when sending
credentials beyond loopback. In Encoding, choose **Sign in for browser playback**
and use username `operator` with that password. Creation, status inspection and
every full, HEAD or byte-range media request require HTTP Basic authentication.
Mutation requests also retain the trusted Origin/Host and JSON checks.

Choose **Check browser playback**, then **Create browser rendition**. The Encode
worker records queued, generating, complete, failed or interrupted status. A
worker interruption never automatically retries generation. Refreshing status or
returning to the same output in that browser tab resumes inspection by the saved
request ID. A saved rendition from an earlier file or authority generation is
labeled historical beside current inspection. Canonical MKV bytes and normal publication remain unchanged.

The worker probes actual canonical streams before choosing conversion. It copies
compatible 8-bit `yuv420p` H.264 Baseline, Main or High video at level 4.2 or
below and AAC-LC audio. It converts other video to H.264 High, level 4.1,
8-bit `yuv420p`, at most 1920x1080, 30 fps and CRF 20. Incompatible audio becomes
AAC-LC stereo, 48 kHz, 192 kbit/s. Compatible streams can still be copied when
another stream needs conversion. Silent video is labeled as having no audio.
The separate MP4 uses fast-start metadata and omits container metadata and chapters.

The review and saved request label actual source and rendition codecs, copied
and converted streams, audio language/title and conversion differences. A completed
rendition also reports its observed output stream inventory. Soft
subtitles, including DVD bitmap subtitles, are omitted by default. Choose one
actual subtitle in **Burn one subtitle into a separate rendition** to review
and request a separate MP4 with those captions in its video. DVD/DVB/PGS bitmap
and supported text subtitles can be burned. Other soft subtitle streams remain
omitted and labeled. Burning requires video conversion even when H.264 could
otherwise be copied. The selected stream and codec, language and title remain
recorded. A changed selection needs a fresh review token and mutation key.

The command, tool version and original output evidence remain recorded. Source
and rendition durations must agree within 250 ms for mux timestamp rounding
and AAC padding. Wrong codecs, incomplete coverage and failed conversion never
publish playable media. Conversion failures report `RENDITION_CONVERSION_FAILED`;
copy-only failures retain `RENDITION_REMUX_FAILED`. Failed probes, missing or
unsupported subtitle choices and unsupported video-stream counts have specific
unavailable reasons. Generation temporarily needs a complete verified canonical
snapshot in addition to the resulting MP4.

The JSON CLI calls the same application operations without the web service:

```sh
rip-dvd encode-output rendition-availability <artifact-identity>
rip-dvd encode-output request-rendition <artifact-identity> --key <mutation-key> \
  --json '{"reviewToken":"<exact-token-from-rendition-availability>"}'
rip-dvd encode-output inspect-rendition <request-id>

# Use the actual subtitle index returned in the probed inventory.
rip-dvd encode-output rendition-availability <artifact-identity> \
  --json '{"burnSubtitleIndex":2}'
rip-dvd encode-output request-rendition <artifact-identity> --key <new-mutation-key> \
  --json '{"reviewToken":"<token-from-selected-subtitle-review>","burnSubtitleIndex":2}'
```

`--file` and `--stdin` also accept the request JSON. An exact mutation-key replay
returns the original admission, while inspection returns current durable status.
Changed input conflicts with a used key. A stale review creates no request and
returns current authority and file identities. Readiness includes active
rendition work for quiescent deployment checks.

Playback is ordinary viewing of a finished Encode Output even when source
correspondence is unknown. It claims no damage-targeted seek, watchability,
validation success or Keep decision. A safely retained validation-failed source
stays visibly failed, and its job, validation, provenance and existing normal
output remain unchanged. Rendition work does not acknowledge output inspection
or release Damage Preview retention.

The focused command/HTTP/worker tests use persisted synthetic outputs. The
separate `pnpm test:rendition-media` gate requires real `ffmpeg`, `ffprobe` and
Linux process locks. Browser coverage is authored for stable desktop Chrome and
mobile WebKit using actual synthetic MP4 media. Mobile WebKit automation is an
approximation; the release gate also requires current mobile Safari validation.

`pnpm test:browser:renditions` prepares its synthetic archive fixtures in test
mode. Its standalone web server runs in production mode, and rendition
generation uses the real media tools and Linux process locks.

The rendition browser gate can use a separately running isolated synthetic
server through `RIP_DVD_RENDITION_BROWSER_BASE_URL`. Run its preparation test on
Linux, then supply the generated private `seeded.json` through
`RIP_DVD_RENDITION_BROWSER_FIXTURE` when the browser runs on another host.
External mode requires `RIP_DVD_RENDITION_BROWSER_GATE=true` and does not start
or reseed that server. This lets an installed stable Chrome browser inspect the
same Linux-produced rendition without substituting an emulated browser.
Serve the external fixture through `test/browser/rendition-fault-proxy.mjs`,
with `RIP_DVD_RENDITION_BROWSER_UPSTREAM` pointing to the isolated production
server. The opt-in proxy preserves endpoint authorization and injects real HTTP
416 responses for the error case, including native media loaders that bypass
browser request interception. Audio analysis uses a separate page because Web
Audio reroutes the media element's audio.

The [viewing conversion validation matrix](docs/browser-rendition-validation.md)
records the synthetic media cases, browser commands, installed CLI coverage and
physical mobile Safari checks required for incompatible streams and burned subtitles.
