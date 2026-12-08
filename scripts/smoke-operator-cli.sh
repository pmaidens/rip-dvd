#!/bin/sh

set -eu

script_directory="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
repository_root="$(CDPATH= cd -- "$script_directory/.." && pwd)"
project_name="rip-dvd-cli-smoke-$$"
rescue_fixture_image="$project_name-rescue-fixture"
temporary_directory="$(mktemp -d "${TMPDIR:-/tmp}/rip-dvd-cli-smoke.XXXXXX")"

cleanup() {
  docker compose --project-name "$project_name" --profile maintenance \
    down --volumes --remove-orphans >/dev/null 2>&1 || true
  docker image rm "$rescue_fixture_image" >/dev/null 2>&1 || true
  rm -rf "$temporary_directory"
}
trap cleanup EXIT HUP INT TERM

cd "$repository_root"
export COMPOSE_PROJECT_NAME="$project_name"
export TMDB_API_KEY="" TMDB_API_TOKEN=""
# Fixture writes must never inherit an operator's bind mounts or local overlays.
export COMPOSE_FILE="$repository_root/compose.yaml"
export RIP_DVD_MEDIA_LIBRARY_HOST_PATH=rip-dvd-media
export RIP_DVD_ORIGINALS_LIBRARY_HOST_PATH=rip-dvd-originals
export TMDB_API_KEY= TMDB_API_TOKEN= TMDB_ARTWORK_PERMISSION= TMDB_ARTWORK_COMPOSITION_PERMISSION=
./install.sh --bin-dir "$temporary_directory/bin" >/dev/null
installed_cli="$temporary_directory/bin/rip-dvd"

invoke() {
  "$installed_cli" "$@"
}

assert_json_fields() {
  node --input-type=module -e '
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    const text = Buffer.concat(chunks).toString("utf8");
    const value = JSON.parse(text);
    for (const assertion of process.argv.slice(1)) {
      const separator = assertion.indexOf("=");
      const path = assertion.slice(0, separator).split(".");
      const expected = assertion.slice(separator + 1);
      const actual = path.reduce((current, part) => current?.[part], value);
      if (String(actual) !== expected) process.exit(1);
    }
  ' "$@"
}

docker compose --project-name "$project_name" --profile maintenance build operator-cli
docker compose --project-name "$project_name" --profile maintenance run --rm \
  --entrypoint ffprobe operator-cli -version >/dev/null

# Observe persisted attempt timing through the installed executable.
timing_job="$(docker compose --project-name "$project_name" --profile maintenance run --rm --no-deps --no-TTY --entrypoint node operator-cli --input-type=module <<'JAVASCRIPT'
import { DatabaseSync } from 'node:sqlite';
import { createLegacySidecarDataAccess } from './apps/operator-cli/node_modules/@rip-dvd/data-access/dist/legacy-sidecars.js';
import { loadConfig } from './apps/operator-cli/node_modules/@rip-dvd/config/dist/index.js';
const config = loadConfig();
const access = createLegacySidecarDataAccess({ databasePath: config.databasePath });
try {
  const drive = access.catalog.upsertOpticalDrive({ devicePath: '/dev/synthetic-timing', isPresent: true });
  const disc = access.catalog.registerDetectedDisc({ opticalDriveId: drive.id, discKind: 'dvd', fingerprint: 'synthetic-installed-timing' });
  access.catalog.updateDetectedDiscStatus(disc.id, 'scanned');
  const request = access.archiveRequests.create({ detectedDiscId: disc.id });
  const sqlite = new DatabaseSync(config.databasePath);
  try {
    sqlite.prepare("UPDATE archive_requests SET status = 'needs_attention' WHERE id = ?").run(request.id);
    sqlite.prepare(`INSERT INTO archive_jobs
      (id, archive_request_id, detected_disc_id, attempt_ordinal, status, last_progress_at, started_at, completed_at, created_at, updated_at)
      VALUES (?, ?, ?, 1, 'failed', 1000, 1000, 4750, 1000, 4750)`)
      .run('synthetic-installed-timing-job', request.id, disc.id);
  } finally { sqlite.close(); }
  process.stdout.write('synthetic-installed-timing-job');
} finally { access.close(); }
JAVASCRIPT
)"
for timing_observation in 1 2; do
  timing_result="$(invoke inspect archive-jobs "$timing_job")"
  printf '%s\n' "$timing_result" | assert_json_fields \
    'item.status=failed' 'item.timing.state=final' 'item.timing.elapsedSeconds=3' \
    'item.timing.startedAt=1970-01-01T00:00:01.000Z' \
    'item.timing.completedAt=1970-01-01T00:00:04.750Z'
done
timing_request="$(printf '%s\n' "$timing_result" | node -e '
  const job = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
  process.stdout.write(job.item.archiveRequest.id);
')"
request_result="$(invoke inspect archive-requests "$timing_request")"
printf '%s\n' "$request_result" | assert_json_fields 'item.origin=manual'
invoke inspect archive-requests "$timing_request" --view summary | assert_json_fields \
  "item.id=$timing_request" "item.currentAttemptId=$timing_job"
invoke inspect archive-jobs "$timing_job" --view summary | assert_json_fields \
  'item.target.kind=archive-requests' "item.target.id=$timing_request"
invoke disc-intake history archive-requests "$timing_request" | assert_json_fields \
  "parentId=$timing_request" "items.0.id=$timing_job"
invoke disc-intake report archive-requests "$timing_request" "$timing_job" | assert_json_fields \
  "parentId=$timing_request" "attempt.id=$timing_job" 'availability=available'

notification_status="$(invoke notifications status)"
printf '%s\n' "$notification_status" | assert_json_fields \
  'schemaVersion=1' 'configured=false'
notification_deliveries="$(invoke notifications deliveries --limit 1)"
printf '%s\n' "$notification_deliveries" | assert_json_fields 'schemaVersion=1'

help_output="$(invoke)"
printf '%s\n' "$help_output" | assert_json_fields \
  'schemaVersion=1' 'usage=rip-dvd <command>'

disc_intake="$(invoke disc-intake overview)"
printf '%s\n' "$disc_intake" | assert_json_fields 'schemaVersion=1' 'drives.length=1' \
  'drives.0.connection.state=connected' 'drives.0.insertion.state=unknown' \
  'drives.0.presentation.ring=unfilled' 'counts.active=0' 'counts.saved=0' 'counts.needAttention=1'

invoke disc-intake previous | assert_json_fields 'schemaVersion=1' 'totalCount=1' \
  'items.length=1' 'items.0.target.kind=archive-requests' "items.0.target.id=$timing_request" \
  'items.0.reason.code=archive_failed' 'previousCursor=null' 'nextCursor=null'

reviewed_retry="$(node -p 'JSON.stringify({ status: "needs_attention", attemptId: process.argv[1] })' "$timing_job")"
for retry_response in 1 2; do
  invoke retry-archive-request --archive-request-id "$timing_request" \
    --key synthetic-installed-archive-retry --json "$reviewed_retry" | assert_json_fields \
    "archiveRequest.id=$timing_request" 'archiveRequest.status=pending'
done

drive_order="$(invoke optical-drive-order get)"
printf '%s\n' "$drive_order" | assert_json_fields 'schemaVersion=1' 'revision=0' 'driveIds.length=1'
drive_order_review="$(printf '%s\n' "$drive_order" | node -e '
  const { revision, membershipToken, driveIds } = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
  process.stdout.write(JSON.stringify({ expectedRevision: revision, membershipToken, driveIds }));
')"
drive_order_saved="$(invoke optical-drive-order set --key synthetic-installed-drive-order --json "$drive_order_review")"
printf '%s\n' "$drive_order_saved" | assert_json_fields 'schemaVersion=1' 'revision=1' 'driveIds.length=1'
drive_order_replayed="$(invoke optical-drive-order set --key synthetic-installed-drive-order --json "$drive_order_review")"
[ "$drive_order_saved" = "$drive_order_replayed" ]
printf '%s\n' "$(invoke disc-intake overview)" | assert_json_fields 'driveOrderRevision=1' 'drives.length=1'

# Exercise inspection history and an explicit attempt report through the installed executable.
inspection_id="$(docker compose --project-name "$project_name" --profile maintenance run --rm --no-deps --no-TTY --entrypoint node operator-cli --input-type=module <<'JAVASCRIPT'
import { createDataAccess } from './apps/operator-cli/node_modules/@rip-dvd/data-access/dist/index.js';
import { loadConfig } from './apps/operator-cli/node_modules/@rip-dvd/config/dist/index.js';
const access = createDataAccess({ databasePath: loadConfig().databasePath });
try {
  const drive = access.catalog.upsertOpticalDrive({
    devicePath: '/dev/synthetic-inspection-report', isPresent: true, isEnabled: true,
  });
  const { inspection, claim } = access.discInspections.beginOrResume({
    opticalDriveId: drive.id, mediaGeneration: 'synthetic-installed-investigation', mediaCapacityBytes: 2048,
  });
  access.discInspections.record(claim, { type: 'fail', reasonCode: 'drive_not_ready' });
  process.stdout.write(inspection.id);
} finally { access.close(); }
JAVASCRIPT
)"
inspection_summary="$(invoke inspect disc-inspections "$inspection_id" --view summary)"
printf '%s\n' "$inspection_summary" | assert_json_fields "item.id=$inspection_id" 'item.status=failed'
inspection_history="$(invoke disc-intake history disc-inspections "$inspection_id" --limit 1)"
printf '%s\n' "$inspection_history" | assert_json_fields "inspectionId=$inspection_id" \
  'items.0.attemptNumber=1' 'items.0.outcome=failed'
inspection_attempt="$(printf '%s\n' "$inspection_history" | node -e '
  const history = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
  process.stdout.write(history.items[0].id);
')"
inspection_report="$(invoke disc-intake report disc-inspections "$inspection_id" "$inspection_attempt")"
printf '%s\n' "$inspection_report" | assert_json_fields "inspectionId=$inspection_id" \
  "attempt.id=$inspection_attempt" 'availability=available'

# Exercise the installed identification commands against a synthetic Disc Record.
docker compose --project-name "$project_name" --profile maintenance run --rm --no-deps --no-TTY --entrypoint node operator-cli --input-type=module <<'JAVASCRIPT'
import { DatabaseSync } from 'node:sqlite';
import { loadConfig } from './apps/operator-cli/node_modules/@rip-dvd/config/dist/index.js';
const sqlite = new DatabaseSync(loadConfig().databasePath);
try {
  sqlite.prepare('INSERT INTO disc_records (id, dvd_metadata_fingerprint, created_at) VALUES (?, ?, ?)')
    .run('synthetic-installed-disc-record', `dvdmeta-sha256:${"1".repeat(64)}`, 1000);
  sqlite.prepare('INSERT INTO disc_records (id, dvd_metadata_fingerprint, created_at) VALUES (?, ?, ?)')
    .run('synthetic-installed-release-member', `dvdmeta-sha256:${"2".repeat(64)}`, 1000);
} finally { sqlite.close(); }
JAVASCRIPT
record_id=synthetic-installed-disc-record
release_review="$(invoke release search --query "Synthetic Tern Package" --exact true)"
printf '%s\n' "$release_review" | assert_json_fields 'items.length=0'
release_input="$(printf '%s\n' "$release_review" | node -p '
  JSON.stringify({label:"Synthetic Tern Package",discNumber:"1",expectedDuplicateToken:JSON.parse(require("node:fs").readFileSync(0,"utf8")).duplicateReview})
')"
release_saved="$(invoke release create "$record_id" --key synthetic-installed-release-create --json "$release_input")"
printf '%s\n' "$release_saved" | assert_json_fields 'release.membershipCount=1' "membership.discRecordId=$record_id"
release_id="$(printf '%s\n' "$release_saved" | node -p 'JSON.parse(require("node:fs").readFileSync(0,"utf8")).release.id')"
invoke release search --query 'Tern Package' | assert_json_fields "items.0.id=$release_id"
invoke release put-membership "$release_id" --key synthetic-installed-release-link \
  --json '{"discRecordId":"synthetic-installed-release-member","expectedMembershipRevision":null,"discNumber":"3","role":"Bonus"}' \
  | assert_json_fields 'release.membershipCount=2' 'membership.discNumber=3' 'membership.role=Bonus'
invoke release show "$release_id" --disc-record-id synthetic-installed-release-member --limit 1 \
  | assert_json_fields 'release.membershipCount=2' 'currentMembership.discNumber=3' 'memberships.length=1'
[ "$release_saved" = "$(invoke release create "$record_id" --key synthetic-installed-release-create --json "$release_input")" ]
printf '%s\n' "$(invoke disc-identification show "$record_id")" | assert_json_fields \
  "discRecordId=$record_id" 'decisionRevision=0' 'provenance=null'
decision='{"expectedDecisionRevision":0,"kind":"movie","title":"The Tern Signal"}'
identified="$(invoke disc-identification save "$record_id" --key synthetic-installed-identify --json "$decision")"
printf '%s\n' "$identified" | assert_json_fields 'decisionRevision=1' 'identity.title=The Tern Signal'
printf '%s\n' "$(invoke disc-identification mark-unidentified "$record_id" --key synthetic-installed-unidentify \
  --json '{"expectedDecisionRevision":1}')" | assert_json_fields 'decisionRevision=2' 'identity=null' 'provenance.kind=operator'
[ "$identified" = "$(invoke disc-identification save "$record_id" --key synthetic-installed-identify --json "$decision")" ]
printf '%s\n' "$(invoke disc-identification show "$record_id")" | assert_json_fields 'decisionRevision=2' 'identity=null'
invoke media-item create --key synthetic-installed-candidate --kind movie --title "The Tern Signal" --year 2020 \
  --tmdb-id 17 --tmdb-type movie >/dev/null
search_result="$(invoke disc-identification search "$record_id" --query "Tern Signal" --source local)"
printf '%s\n' "$search_result" | assert_json_fields \
  'local.state=results' 'local.candidates.0.title=The Tern Signal' 'provider.state=not_requested'
query_id="$(printf '%s\n' "$search_result" | node -p 'JSON.parse(require("node:fs").readFileSync(0, "utf8")).queryId')"
preview_handle="$(printf '%s\n' "$search_result" | node -p 'JSON.parse(require("node:fs").readFileSync(0, "utf8")).local.candidates[0].previewHandle')"
printf '%s\n' "$(invoke disc-identification preview "$record_id" --query-id "$query_id" --handle "$preview_handle")" |
  assert_json_fields 'state=permission_unavailable' "discRecordId=$record_id" "queryId=$query_id"
preview="$(docker compose --project-name "$project_name" --profile maintenance run --rm --no-deps --no-TTY \
  -e TMDB_ARTWORK_PERMISSION=true -e TMDB_API_TOKEN=synthetic-artwork-token --entrypoint node operator-cli \
  --input-type=module - "$record_id" "$query_id" "$preview_handle" <<'JAVASCRIPT'
const [recordId, queryId, handle] = process.argv.slice(2);
const entry = './apps/operator-cli/dist/entry.js';
const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR42mMwqiwEAAH9AR1GV+5fAAAAAElFTkSuQmCC', 'base64');
globalThis.fetch = async (input) => {
  const url = new URL(input);
  if (url.pathname === '/3/movie/17') return Response.json({ poster_path: '/synthetic.png' });
  if (url.pathname === '/3/configuration') return Response.json({ images: {
    secure_base_url: 'https://image.tmdb.org/t/p/', poster_sizes: ['w92', 'w154', 'original'],
  } });
  if (url.href === 'https://image.tmdb.org/t/p/w154/synthetic.png') {
    return new Response(bytes, { headers: { 'Content-Type': 'image/png' } });
  }
  throw new Error('Unexpected synthetic artwork request');
};
process.argv = [process.execPath, entry, 'disc-identification', 'preview', recordId, '--query-id', queryId, '--handle', handle];
await import(entry);
JAVASCRIPT
)"
printf '%s\n' "$preview" | assert_json_fields 'state=available' 'media.contentType=image/png' 'provenance.rendition=w154'
[ "$preview" = "$(TMDB_ARTWORK_PERMISSION=true invoke disc-identification preview "$record_id" --query-id "$query_id" --handle "$preview_handle")" ]
candidate_decision="$(printf '%s\n' "$search_result" | node -e '
  const result = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
  process.stdout.write(JSON.stringify({expectedDecisionRevision: 2, candidate: result.local.candidates[0].selection}));
')"
printf '%s\n' "$(invoke disc-identification save "$record_id" --key synthetic-installed-select --json "$candidate_decision")" |
  assert_json_fields 'decisionRevision=3' 'identity.title=The Tern Signal' 'identity.subject.source=catalog'
printf '%s\n' "$(invoke artwork show "$record_id" --subject-revision 3)" |
  assert_json_fields "discRecordId=$record_id" 'subjectRevision=3' 'choice.language=en' 'poster.state=permission_unavailable'
printf '%s\n' "$(invoke disc-catalog show "$record_id" --collection titles)" | assert_json_fields \
  'schemaVersion=1' "discRecordId=$record_id" 'identification.title=The Tern Signal' \
  'layoutRevision=null' 'page.collection=titles' 'page.availability=unavailable' 'savedArchives.length=0' 'actions.start=false'
printf '%s\n' "$(invoke disc-catalog list --state completed --query synthetic --limit 1)" | assert_json_fields \
  'schemaVersion=1' 'count=0' 'items.length=0'
printf '%s\n' "$(invoke disc-catalog history "$record_id")" | assert_json_fields \
  'schemaVersion=1' "discRecordId=$record_id" 'count=0' 'items.length=0'
if reopen_result="$(invoke disc-catalog reopen "$record_id" --key synthetic-unavailable-reopen --json \
  '{"completedRevisionId":"synthetic-revision","expected":{"identificationRevision":"3","layoutRevision":null,"draftRevision":null}}')"; then
  exit 1
fi
printf '%s\n' "$reopen_result" | assert_json_fields 'error.code=STALE_CATALOG_REVISION' 'error.completedRevisionId=null'
if correction_preview="$(invoke disc-catalog preview "$record_id" --json \
  '{"kind":"movie","intent":"complete","expected":{"identificationRevision":"3","layoutRevision":null,"draftRevision":null},"edits":[]}')"; then
  exit 1
fi
printf '%s\n' "$correction_preview" | assert_json_fields 'error.code=STALE_CATALOG_REVISION'
printf '%s\n' "$(invoke disc-catalog suggest "$record_id")" | assert_json_fields \
  'schemaVersion=1' "discRecordId=$record_id" 'kind=movie' 'status=unavailable' 'questions.0.code=INSPECTION_REQUIRED' 'acceptance=null'
if movie_result="$(invoke disc-catalog save-movie "$record_id" --key synthetic-unavailable-movie --json \
  '{"kind":"movie","intent":"save_draft","expected":{"identificationRevision":"3","layoutRevision":null,"draftRevision":null},"edits":[]}')"; then
  exit 1
fi
printf '%s\n' "$movie_result" | assert_json_fields 'error.code=CATALOG_SOURCE_INVALID'

archive_review_list="$(invoke archive-review list --limit 1)"
printf '%s\n' "$archive_review_list" | assert_json_fields 'schemaVersion=1' 'view=needs_review'

# Use the authored DVD fixture so the installed CLI runs its native inspector.
# Only the fixture writer gets write access to this project's originals volume.
docker build --target handbrake-dvd-scan-test --tag "$rescue_fixture_image" --file docker/runtime.Dockerfile .
docker run --rm --user root --entrypoint cp \
  --mount "type=volume,source=${project_name}_rip-dvd-originals,target=/media/originals" \
  "$rescue_fixture_image" /tmp/saved-dvd-rescue-fixtures/proved.iso /media/originals/synthetic-installed-rescue.iso

handoff_archive="$(docker compose --project-name "$project_name" --profile maintenance run --rm --no-deps --no-TTY \
  --entrypoint node operator-cli --input-type=module <<'JAVASCRIPT'
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createLegacySidecarDataAccess } from './apps/operator-cli/node_modules/@rip-dvd/data-access/dist/legacy-sidecars.js';
import { loadConfig } from './apps/operator-cli/node_modules/@rip-dvd/config/dist/index.js';
const config = loadConfig();
const access = createLegacySidecarDataAccess(config);
try {
  const archivePath = join(config.originalsLibraryPath, 'synthetic-installed-rescue.iso');
  const bytes = readFileSync(archivePath);
  const sectorSizeBytes = 2048;
  const totalSectorCount = bytes.length / sectorSizeBytes;
  const sourceSha256 = createHash('sha256').update(bytes).digest('hex');
  const fingerprint = 'sha256:' + sourceSha256;
  const drive = access.catalog.upsertOpticalDrive({ devicePath: '/dev/synthetic-installed-rescue', isPresent: true });
  const disc = access.catalog.registerDetectedDisc({ opticalDriveId: drive.id, discKind: 'dvd', fingerprint, sizeBytes: bytes.length });
  access.catalog.updateDetectedDiscStatus(disc.id, 'scanned');
  const request = access.archiveRequests.create({ detectedDiscId: disc.id });
  const archive = access.catalog.createOriginalDiscArchive({ detectedDiscId: disc.id, discKind: 'dvd', archiveFormat: 'iso',
    archivePath, fingerprint, sizeBytes: bytes.length });
  const archiveId = archive.id;
  const archiveJobId = 'synthetic-installed-rescue-job';
  const sqlite = new DatabaseSync(config.databasePath);
  try {
    sqlite.prepare("UPDATE archive_requests SET status = 'fulfilled', fulfilled_at = 2000, updated_at = 2000 WHERE id = ?")
      .run(request.id);
    sqlite.prepare(`INSERT INTO archive_jobs
      (id, archive_request_id, detected_disc_id, original_disc_archive_id, attempt_ordinal, status,
       last_progress_at, started_at, completed_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, 1, 'completed', 2000, 1000, 2000, 1000, 2000)`)
      .run(archiveJobId, request.id, disc.id, archiveId);
  } finally {
    sqlite.close();
  }
  const bitmap = Buffer.alloc(Math.ceil(totalSectorCount / 8));
  bitmap[0] = 1; // Sector zero in the authored fixture is zero fill.
  const rescueMapJson = JSON.stringify({
    schemaVersion: 1, archiveRequestId: request.id, fingerprint,
    declaredByteCount: bytes.length, sectorSizeBytes, totalSectorCount, imageFilesystemIdentity: '1:2',
    recoveryPolicyVersion: 'dvd-recovery-v1',
    recoveryProtocol: { protocolVersion: 1, declaredByteCount: bytes.length, recoveredByteCount: bytes.length - sectorSizeBytes,
      recoveryPolicyVersion: 'dvd-recovery-v1', badSectorCount: 1, badAreaCount: 1, badSectorBitmapHex: bitmap.toString('hex') },
  });
  const rescueMapSha256 = createHash('sha256').update(rescueMapJson).digest('hex');
  process.stdout.write(JSON.stringify({
    action: 'handoff_saved_rescue_approval',
    evidence: { schemaVersion: 1, archiveId, archiveJobId, sourceSha256, rescueMapJson, rescueMapSha256 },
    approval: { accepted: true, operator: 'Synthetic Operator', sourceSha256, rescueMapSha256,
      selections: [{ titleNumber: 1, effectiveAngle: 1, chapterStart: 1, chapterEnd: 1 }] },
  }));
} finally {
  access.close();
}
JAVASCRIPT
)"
handoff_file="$temporary_directory/synthetic-handoff.json"
printf '%s\n' "$handoff_archive" > "$handoff_file"
handoff_archive_id="$(node -p 'require(process.argv[1]).evidence.archiveId' "$handoff_file")"
handoff_result="$(invoke archive-review commit "$handoff_archive_id" --key synthetic-installed-approval --file "$handoff_file")"
printf '%s\n' "$handoff_result" | assert_json_fields 'rescue.inspection.paths.0.state=proved' \
  'decisions.length=1' 'decisions.0.selection.titleNumber=1' 'decisions.0.selection.chapterEnd=1'
test "$(invoke archive-review commit "$handoff_archive_id" --key synthetic-installed-approval --file "$handoff_file")" = "$handoff_result"
handoff_decision_id="$(printf '%s\n' "$handoff_result" | node -pe 'JSON.parse(require("node:fs").readFileSync(0)).decisions[0].id')"
invoke archive-review history "$handoff_archive_id" --collection committed-outcomes --history-id "$handoff_decision_id" |
  assert_json_fields "items.0.outcome.decisions.0.id=$handoff_decision_id"
invoke archive-review show "$handoff_archive_id" | assert_json_fields 'archive.integrity=unknown' 'cataloging.completedRevisionId=null'
invoke inspect encode-jobs | assert_json_fields 'items.length=0'

archiving_default="$(invoke archiving-settings get)"
printf '%s\n' "$archiving_default" | assert_json_fields \
  'schemaVersion=1' 'automaticallyArchiveInsertedDvds=false'
archiving_enabled="$(invoke archiving-settings set --key synthetic-smoke-archiving-on --enabled true)"
printf '%s\n' "$archiving_enabled" | assert_json_fields 'automaticallyArchiveInsertedDvds=true'
archiving_readback="$(invoke archiving-settings get)"
printf '%s\n' "$archiving_readback" | assert_json_fields 'automaticallyArchiveInsertedDvds=true'
archiving_disabled="$(invoke archiving-settings set --key synthetic-smoke-archiving-off --enabled false)"
printf '%s\n' "$archiving_disabled" | assert_json_fields 'automaticallyArchiveInsertedDvds=false'

printf '%s\n' "$(invoke artwork-language get)" | assert_json_fields 'schemaVersion=1' 'language=en' 'revision=0'
language_review='{"expectedRevision":0,"language":"fr"}'
language_receipt="$(invoke artwork-language set --key synthetic-smoke-language --json "$language_review")"
printf '%s\n' "$language_receipt" | assert_json_fields 'language=fr' 'revision=1'
printf '%s\n' "$(invoke artwork-language get)" | assert_json_fields 'language=fr' 'revision=1'
printf '%s\n' "$(invoke artwork show "$record_id" --subject-revision 3)" |
  assert_json_fields 'choice.language=fr' 'poster.state=permission_unavailable'
invoke artwork-language set --key synthetic-smoke-language-reset --json '{"expectedRevision":1,"language":"en"}' >/dev/null
test "$(invoke artwork-language set --key synthetic-smoke-language --json "$language_review")" = "$language_receipt"
printf '%s\n' "$(invoke artwork-language get)" | assert_json_fields 'language=en' 'revision=2'

claim_inventory="$(invoke inspect encode-jobs)"
printf '%s\n' "$claim_inventory" | assert_json_fields 'schemaVersion=1' 'kind=encode-jobs' 'items.length=0'

for retired in catalog-review disc-selection; do
  set +e
  retired_result="$(invoke "$retired" show synthetic-missing-archive)"
  retired_status=$?
  set -e
  [ "$retired_status" -eq 2 ]
  printf '%s\n' "$retired_result" | assert_json_fields 'error.code=LEGACY_COMMAND_RETIRED'
done

readiness_help="$(invoke help encode-readiness)"
printf '%s\n' "$readiness_help" | assert_json_fields 'schemaVersion=1'
readiness_choices="$(invoke encode-readiness)"
printf '%s\n' "$readiness_choices" | assert_json_fields 'schemaVersion=1' 'page.offset=0'
set +e
readiness_missing="$(invoke encode-readiness synthetic-missing-archive 2>"$temporary_directory/readiness.stderr")"
readiness_status=$?
set -e
[ "$readiness_status" -eq 2 ]
printf '%s\n' "$readiness_missing" | assert_json_fields 'error.code=NOT_FOUND'

preview_help="$(invoke help damage-preview)"
printf '%s\n' "$preview_help" | assert_json_fields 'schemaVersion=1'

set +e
rendition_missing="$(invoke encode-output rendition-availability \
  encode-output-v1.published.00000000-0000-4000-8000-000000000000 \
  2>"$temporary_directory/rendition.stderr")"
rendition_status=$?
set -e
[ "$rendition_status" -eq 2 ]
printf '%s\n' "$rendition_missing" | assert_json_fields 'error.code=NOT_FOUND'
set +e
rendition_inspection="$(invoke encode-output inspect-rendition 00000000-0000-4000-8000-000000000000 \
  2>"$temporary_directory/rendition-inspection.stderr")"
rendition_inspection_status=$?
set -e
[ "$rendition_inspection_status" -eq 2 ]
printf '%s\n' "$rendition_inspection" | assert_json_fields 'error.code=NOT_FOUND'

receipt_help="$(invoke help encode-output)"
printf '%s\n' "$receipt_help" | assert_json_fields 'schemaVersion=1'
set +e
interval_output="$(invoke encode-output intervals \
  encode-output-v1.published.00000000-0000-4000-8000-000000000000 \
  --json '{"assessmentIdentity":"synthetic-assessment","titleIdentityObservationId":"synthetic-observation","intervalIndexes":[0],"renditionId":"00000000-0000-4000-8000-000000000001"}' \
  2>"$temporary_directory/interval.stderr")"
interval_status=$?
set -e
[ "$interval_status" -eq 2 ]
printf '%s\n' "$interval_output" | assert_json_fields 'error.code=ENCODE_OUTPUT_NOT_FOUND'
set +e
receipt_output="$(invoke encode-output acknowledge-inspection \
  encode-output-v1.published.00000000-0000-4000-8000-000000000000 \
  --key synthetic-smoke-inspection-receipt \
  --json '{"acknowledged":true,"reviewToken":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}' \
  2>"$temporary_directory/receipt.stderr")"
receipt_status=$?
set -e
[ "$receipt_status" -eq 2 ]
printf '%s\n' "$receipt_output" | assert_json_fields 'error.code=OUTPUT_AUTHORITY_CHANGED'
set +e
failed_inspection="$(invoke encode-output inspect \
  encode-output-v1.failed.00000000-0000-4000-8000-000000000000 \
  2>"$temporary_directory/failed-inspection.stderr")"
failed_inspection_status=$?
set -e
[ "$failed_inspection_status" -eq 2 ]
printf '%s\n' "$failed_inspection" | assert_json_fields 'error.code=ENCODE_OUTPUT_NOT_FOUND'
set +e
keep_preflight="$(invoke encode-output keep-preflight \
  encode-output-v1.failed.00000000-0000-4000-8000-000000000000 \
  2>"$temporary_directory/keep-preflight.stderr")"
keep_preflight_status=$?
set -e
[ "$keep_preflight_status" -eq 2 ]
printf '%s\n' "$keep_preflight" | assert_json_fields 'error.code=ENCODE_OUTPUT_NOT_FOUND'
set +e
keep_output="$(invoke encode-output keep \
  encode-output-v1.failed.00000000-0000-4000-8000-000000000000 \
  --key synthetic-smoke-keep \
  --json '{"validationIdentity":"00000000-0000-4000-8000-000000000000","previewToken":"encode-output-keep-preview-v1.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","acknowledged":true}' \
  2>"$temporary_directory/keep.stderr")"
keep_status=$?
set -e
[ "$keep_status" -eq 2 ]
printf '%s\n' "$keep_output" | assert_json_fields 'error.code=OUTPUT_AUTHORITY_CHANGED' 'error.current=null'
set +e
preview_output="$(invoke damage-preview availability synthetic-missing-archive \
  2>"$temporary_directory/preview.stderr")"
preview_status=$?
set -e
[ "$preview_status" -eq 2 ]
printf '%s\n' "$preview_output" | assert_json_fields 'error.code=NOT_FOUND'

for action in delete cleanup; do
  set +e
  removal_output="$(invoke damage-preview "$action" synthetic-missing-request \
    --key "synthetic-smoke-$action" --json '{"mediaToken":"synthetic-reviewed-media"}' \
    2>"$temporary_directory/preview-removal.stderr")"
  removal_status=$?
  set -e
  [ "$removal_status" -eq 2 ]
  printf '%s\n' "$removal_output" | assert_json_fields 'error.code=NOT_FOUND'
done

set +e
verification_output="$(invoke archive-recovery inspect-verification \
  synthetic-missing-recovery \
  2>"$temporary_directory/verification.stderr")"
verification_status=$?
set -e
[ "$verification_status" -eq 2 ]
printf '%s\n' "$verification_output" | assert_json_fields \
  'error.code=NOT_FOUND'

set +e
confirmation_output="$(invoke archive-recovery preview-disc-confirmation \
  synthetic-missing-recovery \
  2>"$temporary_directory/confirmation.stderr")"
confirmation_status=$?
set -e
[ "$confirmation_status" -eq 2 ]
printf '%s\n' "$confirmation_output" | assert_json_fields \
  'error.code=NOT_FOUND'

set +e
reconciliation_output="$(invoke archive-recovery inspect-reconciliation \
  synthetic-missing-recovery \
  2>"$temporary_directory/reconciliation.stderr")"
reconciliation_status=$?
set -e
[ "$reconciliation_status" -eq 2 ]
printf '%s\n' "$reconciliation_output" | assert_json_fields \
  'error.code=NOT_FOUND'

set +e
stop_output="$(invoke archive-recovery stop \
  synthetic-missing-recovery \
  --key synthetic-smoke-recovery-stop-key \
  --attempt-id synthetic-missing-attempt \
  2>"$temporary_directory/recovery-stop.stderr")"
stop_status=$?
set -e
[ "$stop_status" -eq 2 ]
printf '%s\n' "$stop_output" | assert_json_fields \
  'error.code=NOT_FOUND'

set +e
resume_output="$(invoke archive-recovery resume \
  synthetic-missing-recovery \
  --key synthetic-smoke-recovery-resume-key \
  --attempt-id synthetic-missing-attempt \
  --checkpoint-revision 1 \
  --checkpoint-digest 0000000000000000000000000000000000000000000000000000000000000000 \
  --speed-mode low \
  2>"$temporary_directory/recovery-resume.stderr")"
resume_status=$?
set -e
[ "$resume_status" -eq 2 ]
printf '%s\n' "$resume_output" | assert_json_fields \
  'error.code=NOT_FOUND'

recovery_inventory="$(invoke inspect archive-recoveries)"
printf '%s\n' "$recovery_inventory" | assert_json_fields \
  'schemaVersion=1' 'kind=archive-recoveries'

set +e
ranges_output="$(invoke archive-recovery ranges \
  synthetic-missing-recovery \
  2>"$temporary_directory/recovery-ranges.stderr")"
ranges_status=$?
set -e
[ "$ranges_status" -eq 2 ]
printf '%s\n' "$ranges_output" | assert_json_fields \
  'error.code=NOT_FOUND'

set +e
missing_key_output="$(invoke submit-archive-audit 2>"$temporary_directory/missing-key.stderr")"
missing_key_status=$?
set -e
[ "$missing_key_status" -eq 2 ]
printf '%s\n' "$missing_key_output" | assert_json_fields \
  'error.code=INVALID_MUTATION_KEY'

set +e
malformed_output="$({
  invoke media-item create --key synthetic-smoke-malformed-key --json '{'
} 2>"$temporary_directory/malformed.stderr")"
malformed_status=$?
set -e
[ "$malformed_status" -eq 2 ]
printf '%s\n' "$malformed_output" | assert_json_fields \
  'error.code=INVALID_ARGUMENTS'

set +e
retired_output="$(invoke scan 2>"$temporary_directory/retired.stderr")"
retired_status=$?
set -e
[ "$retired_status" -eq 2 ]
printf '%s\n' "$retired_output" | assert_json_fields \
  'error.code=LEGACY_COMMAND_RETIRED'

printf '%s\n' '{"kind":"movie","title":"Synthetic Smoke Film"}' \
  >"$temporary_directory/media-item.json"
file_input_output="$(invoke media-item create \
  --key synthetic-smoke-file-key \
  --file "$temporary_directory/media-item.json")"
printf '%s\n' "$file_input_output" | assert_json_fields \
  'mediaItem.kind=movie' 'mediaItem.title=Synthetic Smoke Film'

audit_output="$(invoke submit-archive-audit \
  --key synthetic-smoke-archive-audit-key --limit 1)"
audit_id="$(printf '%s\n' "$audit_output" | node --input-type=module -e '
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (value.archiveAuditRun?.status !== "queued") process.exit(1);
  process.stdout.write(value.archiveAuditRun.id);
')"
status_output="$(invoke inspect archive-audits "$audit_id")"
printf '%s\n' "$status_output" | assert_json_fields \
  "item.id=$audit_id" 'item.status=queued'

[ -z "$(docker compose --project-name "$project_name" ps --quiet web)" ]

automatic_record="$(docker compose --project-name "$project_name" --profile maintenance run --rm --no-deps --no-TTY --entrypoint node operator-cli --input-type=module <<'JAVASCRIPT'
import { setTimeout } from 'node:timers/promises';
import { loadConfig } from './apps/operator-cli/node_modules/@rip-dvd/config/dist/index.js';
import { createDataAccess } from './apps/operator-cli/node_modules/@rip-dvd/data-access/dist/index.js';
import { createDvdMetadataFingerprint } from './apps/operator-cli/node_modules/@rip-dvd/data-access/dist/dvd-metadata-fingerprint.js';
const access = createDataAccess({ databasePath: loadConfig().databasePath });
try {
  const drive = access.catalog.upsertOpticalDrive({
    devicePath: '/dev/synthetic-installed-automatic-identification', isEnabled: true, isPresent: true,
  });
  const volumeLabel = 'TERN_SIGNAL';
  const titles = [{ number: 1, durationSeconds: 5700, chapters: 2, audioStreams: [], subtitles: [] }];
  const sizeBytes = 4096;
  const fingerprint = createDvdMetadataFingerprint({ sizeBytes, volumeLabel, titles });
  const observation = { opticalDriveId: drive.id, mediaGeneration: 'synthetic-installed-automatic', mediaCapacityBytes: sizeBytes };
  let { claim } = access.discInspections.beginOrResume(observation);
  for (let count = 0; count < 2; count++) {
    await setTimeout(2505);
    ({ claim } = access.discInspections.recordSettlingObservation(claim, observation));
  }
  const disc = access.catalog.registerDetectedDisc({
    opticalDriveId: drive.id, discKind: 'dvd', fingerprint, volumeLabel, sizeBytes,
    scanData: { schemaVersion: 2, contentId: fingerprint, titles },
  });
  const inspection = access.discInspections.record(claim, { type: 'complete', detectedDiscId: disc.id, publishScanned: true });
  process.stdout.write(inspection.discRecordId);
} finally { access.close(); }
JAVASCRIPT
)"
invoke disc-identification show "$automatic_record" | assert_json_fields 'lookup.state=pending' 'decisionRevision=0'

# The independently managed dispatcher must include its runtime dependencies,
# migrate the same SQLite volume, and stop gracefully with no web container.
docker compose --project-name "$project_name" build notification-worker
docker compose --project-name "$project_name" up --detach --no-deps notification-worker
attempt=0
while [ "$attempt" -lt 30 ]; do
  if docker compose --project-name "$project_name" logs --no-color notification-worker 2>&1 \
    | grep -F 'Notification dispatcher started' >/dev/null; then
    break
  fi
  attempt=$((attempt + 1))
  sleep 1
done
[ "$attempt" -lt 30 ]
attempt=0
while [ "$attempt" -lt 15 ]; do
  automatic_result="$(invoke disc-identification show "$automatic_record")"
  if printf '%s\n' "$automatic_result" | node -e '
    const state = JSON.parse(require("node:fs").readFileSync(0, "utf8")).lookup.state;
    process.exitCode = state === "selected" ? 0 : 1;
  '; then
    break
  fi
  attempt=$((attempt + 1))
  sleep 1
done
printf '%s\n' "$automatic_result" | assert_json_fields 'lookup.state=selected' 'identity.title=The Tern Signal' \
  'decisionRevision=0' 'provenance.kind=automatic' 'provenance.evidence.policyVersion=disc-identification-v1'
docker compose --project-name "$project_name" stop --timeout 10 notification-worker
dispatcher_id="$(docker compose --project-name "$project_name" ps --all --quiet notification-worker)"
[ "$(docker inspect --format '{{.State.ExitCode}}' "$dispatcher_id")" -eq 0 ]
docker compose --project-name "$project_name" logs --no-color notification-worker 2>&1 \
  | grep -F 'Notification worker received SIGTERM; stopping' >/dev/null

release_review="$(invoke release search --query 'Synthetic Tern Automatic Edition' --exact true)"
release_token="$(printf '%s\n' "$release_review" | node -p 'JSON.parse(require("fs").readFileSync(0)).duplicateReview')"
release_created="$(invoke release create "$automatic_record" --key synthetic-installed-release --json \
  "{\"label\":\"Synthetic Tern Automatic Edition\",\"expectedDuplicateToken\":\"$release_token\",\"discNumber\":\"1\"}")"
release_id="$(printf '%s\n' "$release_created" | node -p 'JSON.parse(require("fs").readFileSync(0)).release.id')"
invoke release put-membership "$release_id" --key synthetic-installed-membership --json \
  "{\"discRecordId\":\"$automatic_record\",\"expectedMembershipRevision\":1,\"discNumber\":\"2\",\"role\":\"Feature\"}" \
  | assert_json_fields 'membership.revision=2' 'membership.discNumber=2' 'membership.role=Feature'
invoke disc-identification save "$automatic_record" --key synthetic-installed-context --json \
  "{\"expectedDecisionRevision\":0,\"releaseId\":\"$release_id\"}" \
  | assert_json_fields "releaseId=$release_id" 'identity.title=The Tern Signal' 'provenance.kind=automatic'
removal_input="{\"discRecordId\":\"$automatic_record\",\"expectedMembershipRevision\":2,\"expectedLastMember\":true,\"emptyRelease\":\"delete\"}"
removed="$(invoke release remove-membership "$release_id" --key synthetic-installed-removal --json "$removal_input")"
printf '%s\n' "$removed" | assert_json_fields "releaseId=$release_id" 'release=null' 'membership=null'
[ "$removed" = "$(invoke release remove-membership "$release_id" --key synthetic-installed-removal --json "$removal_input")" ]
invoke disc-identification show "$automatic_record" | assert_json_fields 'releaseId=null' 'releaseMemberships.length=0' \
  'identity.title=The Tern Signal' 'provenance.kind=automatic'

printf 'Operator CLI and notification dispatcher deployment smoke passed.\n'

# Author canonical synthetic media inside the service namespace, then export
# through the installed caller wrapper. No caller directory is bind-mounted.
docker compose --project-name "$project_name" build encode-worker
# Only this synthetic request directory is initialized by root. The ordinary
# worker writes its media; web and CLI retain their read-only library mounts.
docker compose --project-name "$project_name" run --rm --no-deps --user 0:0 \
  --entrypoint node encode-worker --input-type=module <<'JAVASCRIPT'
import { mkdirSync, chownSync } from 'node:fs';
import { join } from 'node:path';
import { loadConfig } from './apps/encode-worker/node_modules/@rip-dvd/config/dist/index.js';
const directory = join(loadConfig().mediaLibraryPath, '.damage-previews', '11111111-2222-4333-8444-555555555555');
mkdirSync(directory, { recursive: true });
chownSync(directory, 1000, 1000);
JAVASCRIPT
preview_fixture="$(docker compose --project-name "$project_name" --profile maintenance run --rm --no-deps --no-TTY --entrypoint node encode-worker --input-type=module <<'JAVASCRIPT'
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createLegacySidecarDataAccess } from './apps/encode-worker/node_modules/@rip-dvd/data-access/dist/legacy-sidecars.js';
import { loadConfig } from './apps/encode-worker/node_modules/@rip-dvd/config/dist/index.js';
const config = loadConfig();
const access = createLegacySidecarDataAccess({ databasePath: config.databasePath });
const drive = access.catalog.upsertOpticalDrive({ devicePath: '/dev/synthetic-preview-export', isPresent: true });
const disc = access.catalog.registerDetectedDisc({ opticalDriveId: drive.id, discKind: 'dvd', fingerprint: 'sha256:' + 'f'.repeat(64), volumeLabel: 'SYNTHETIC_PREVIEW_EXPORT', scanData: { schemaVersion: 2, contentId: 'sha256:' + 'f'.repeat(64), titles: [{ number: 1, durationSeconds: 1, chapters: 1, audioStreams: [], subtitles: [] }] } });
access.catalog.updateDetectedDiscStatus(disc.id, 'scanned');
access.catalog.updateDetectedDiscStatus(disc.id, 'approved');
const archive = access.catalog.createOriginalDiscArchive({ detectedDiscId: disc.id, discKind: 'dvd', archiveFormat: 'iso', archivePath: '/data/synthetic-preview.iso', fingerprint: disc.fingerprint });
const id = '11111111-2222-4333-8444-555555555555';
const identity = `damage-preview-v1.${id}.0`;
const path = join(config.mediaLibraryPath, '.damage-previews', id, '0.mkv');
execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=64x64:r=10', '-t', '1', '-c:v', 'ffv1', path], { stdio: 'pipe' });
const bytes = readFileSync(path);
const sha256 = createHash('sha256').update(bytes).digest('hex');
const selection = { mode: 'ordinary_playback', titleIdentityObservationId: 'synthetic-observation', playbackRange: { startMilliseconds: 0, endMilliseconds: 1000 }, streams: { audio: [], subtitles: [] }, encodingProfileId: 'synthetic-profile' };
const checkpoint = { manifestId: 'synthetic-manifest', manifestRevision: 1, manifestDigest: 'f'.repeat(64), publicationDigest: 'f'.repeat(64) };
const record = { id, originalDiscArchiveId: archive.id, status: 'complete', preflightToken: 'synthetic-reviewed-token', selectionJson: JSON.stringify(selection), reviewJson: JSON.stringify({ reviewedRequest: { ...selection, originalDiscArchiveId: archive.id, archive: { fingerprint: archive.fingerprint, path: archive.archivePath, catalogRevision: archive.updatedAt.toISOString() }, recovery: null, title: null, sourceTitle: null, encodingProfile: null, checkpoint }, clips: [selection.playbackRange] }), workerId: null, cancellationRequested: false, reason: null, progress: { completedClips: 1, totalClips: 1, percent: 100 }, commands: [], toolVersions: { ffmpeg: 'synthetic-smoke' }, deviations: [], artifacts: [{ identity, path, sizeBytes: bytes.length, sha256, mediaType: 'video/x-matroska', coverage: selection.playbackRange, durationMilliseconds: 1000 }], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
const sqlite = new DatabaseSync(config.databasePath);
sqlite.prepare('INSERT INTO damage_previews (id, original_disc_archive_id, status, record, created_at) VALUES (?, ?, ?, ?, ?)').run(id, archive.id, record.status, JSON.stringify(record), Date.now());
sqlite.close(); access.close();
process.stdout.write(JSON.stringify({ identity, sha256, sizeBytes: bytes.length }));
JAVASCRIPT
)"
preview_identity="$(printf '%s' "$preview_fixture" | node -e 'let t="";for await(const c of process.stdin)t+=c;process.stdout.write(JSON.parse(t).identity)' --input-type=module)"
# Preview renditions use the same installed operation, independently of canonical export.
export RIP_DVD_BROWSER_RENDITIONS_ENABLED=true
preview_rendition_availability="$(invoke damage-preview rendition-availability "$preview_identity")"
printf '%s\n' "$preview_rendition_availability" | assert_json_fields 'available=true' 'source.kind=damage_preview' 'conversion.kind=h264_aac_transcode'
preview_rendition_review="$(printf '%s' "$preview_rendition_availability" | node --input-type=module -e 'let t="";for await(const c of process.stdin)t+=c;process.stdout.write(JSON.stringify({reviewToken:JSON.parse(t).reviewToken}))')"
preview_rendition_request="$(invoke damage-preview request-rendition "$preview_identity" --key synthetic-installed-preview-rendition --json "$preview_rendition_review")"
printf '%s\n' "$preview_rendition_request" | assert_json_fields 'status=queued' 'source.kind=damage_preview' 'playback.kind=damage_preview_sample' 'playback.watchability=not_assessed'
[ "$(invoke damage-preview request-rendition "$preview_identity" --key synthetic-installed-preview-rendition --json "$preview_rendition_review")" = "$preview_rendition_request" ]
preview_rendition_id="$(printf '%s' "$preview_rendition_request" | node --input-type=module -e 'let t="";for await(const c of process.stdin)t+=c;process.stdout.write(JSON.parse(t).id)')"
[ "$(invoke damage-preview inspect-rendition "$preview_rendition_id")" = "$preview_rendition_request" ]
unset RIP_DVD_BROWSER_RENDITIONS_ENABLED
preview_export="$(invoke damage-preview export "$preview_identity" --destination "$temporary_directory/caller-preview.mkv")"
printf '%s\n' "$preview_export" | assert_json_fields \
  "artifactIdentity=$preview_identity" 'mediaType=video/x-matroska' \
  "path=$temporary_directory/caller-preview.mkv" 'preview.generationStatus=complete'
node --input-type=module - "$temporary_directory/caller-preview.mkv" "$preview_fixture" <<'JAVASCRIPT'
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
const media = readFileSync(process.argv[2]);
const expected = JSON.parse(process.argv[3]);
assert.equal(media.length, expected.sizeBytes);
assert.equal(createHash('sha256').update(media).digest('hex'), expected.sha256);
JAVASCRIPT
printf 'Canonical preview export to the executing caller passed.\n'

set +e
invalid_preview_export="$(invoke damage-preview export "$preview_identity" --destination "$temporary_directory/missing-parent/preview.mkv")"
invalid_preview_status=$?
set -e
[ "$invalid_preview_status" -eq 2 ]
printf '%s\n' "$invalid_preview_export" | assert_json_fields 'error.code=EXPORT_DESTINATION_UNAVAILABLE'

# Real installed CLI admission must work with read-only source and output mounts.
# The configured writable Encode worker, started separately, owns the unlink.
docker compose --project-name "$project_name" --profile maintenance config --format json | node --input-type=module -e '
  let text=""; for await (const chunk of process.stdin) text+=chunk;
  const config=JSON.parse(text);
  for (const service of ["web","operator-cli"]) {
    for (const target of ["/media/movies","/media/originals"]) {
      if (!config.services[service].volumes.some(v=>v.target===target&&v.read_only===true)) process.exit(1);
    }
  }
'
preview_request='11111111-2222-4333-8444-555555555555'
preview_state="$(invoke damage-preview inspect "$preview_request")"
removal_input="$(printf '%s' "$preview_state" | node --input-type=module -e 'let text="";for await(const chunk of process.stdin)text+=chunk;process.stdout.write(JSON.stringify({mediaToken:JSON.parse(text).media.token}));')"
removal_accepted="$(invoke damage-preview delete "$preview_request" --key synthetic-installed-preview-delete --json "$removal_input")"
printf '%s\n' "$removal_accepted" | assert_json_fields 'media.state=removing' 'media.removal.state=pending'
set +e
pending_export="$(invoke damage-preview export "$preview_identity" --destination "$temporary_directory/pending-preview.mkv")"
pending_export_status=$?
set -e
[ "$pending_export_status" -eq 2 ]
printf '%s\n' "$pending_export" | assert_json_fields 'error.code=DAMAGE_PREVIEW_MEDIA_REMOVING'
docker compose --project-name "$project_name" up --detach --no-deps encode-worker
attempt=0
while [ "$attempt" -lt 30 ]; do
  completed_removal="$(invoke damage-preview inspect "$preview_request")"
  if printf '%s\n' "$completed_removal" | assert_json_fields 'media.removal.state=complete'; then break; fi
  attempt=$((attempt + 1))
  sleep 1
done
[ "$attempt" -lt 30 ]
printf '%s\n' "$completed_removal" | assert_json_fields 'media.state=removed' 'generationStatus=complete'
docker compose --project-name "$project_name" stop --timeout 10 encode-worker
removal_replayed="$(invoke damage-preview delete "$preview_request" --key synthetic-installed-preview-delete --json "$removal_input")"
[ "$removal_replayed" = "$removal_accepted" ]
set +e
deleted_export="$(invoke damage-preview export "$preview_identity" --destination "$temporary_directory/deleted-preview.mkv")"
deleted_export_status=$?
set -e
[ "$deleted_export_status" -eq 2 ]
printf '%s\n' "$deleted_export" | assert_json_fields 'error.code=DAMAGE_PREVIEW_MEDIA_DELETED'
# Historical preview media is gone; retained request evidence still supports
# read-only recreation inspection, but this fixture has no proved source image.
recreation_review="$(invoke damage-preview recreate "$preview_request")"
printf '%s\n' "$recreation_review" | assert_json_fields 'schemaVersion=1' 'exact.available=false'
recreation_input="$(printf '%s' "$recreation_review" | node --input-type=module -e '
  let text = ""; for await (const chunk of process.stdin) text += chunk;
  const review = JSON.parse(text);
  if (!review.exact.reasons.some(reason => reason.code === "DAMAGE_PREVIEW_OLD_SOURCE_UNAVAILABLE")) process.exit(1);
  process.stdout.write(JSON.stringify({ mode: "exact", recreationToken: review.recreationToken, preflightToken: review.preflight.preflightToken }));
')"
set +e
recreation_unavailable="$(invoke damage-preview recreate "$preview_request" --key synthetic-installed-recreation-unavailable --json "$recreation_input")"
recreation_status=$?
set -e
[ "$recreation_status" -eq 2 ]
printf '%s\n' "$recreation_unavailable" | assert_json_fields 'error.code=DAMAGE_PREVIEW_EXACT_RECREATION_UNAVAILABLE'
printf 'Installed read-only CLI admission, writable worker removal, replay and recreation inspection passed.\n'

source_enqueue_help="$(invoke help encode-enqueue)"
source_requeue_help="$(invoke help encode-requeue)"
printf '%s\n%s\n' "$source_enqueue_help" "$source_requeue_help" | node --input-type=module -e '
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  for (const line of Buffer.concat(chunks).toString("utf8").trim().split("\n")) {
    const value = JSON.parse(line);
    const options = value.command.inputs.options;
    if (["--binding-id", "--completed-revision-id", "--source-decision"].some(option => !options.includes(option))) process.exit(1);
  }
'
set +e
invalid_source_decision="$(invoke encode-enqueue --key synthetic-source-decision \
  --binding-id synthetic-binding --completed-revision-id synthetic-revision --encoding-profile-id synthetic-profile \
  --output-path /media/movies/synthetic.mkv --source-decision '{')"
invalid_source_status=$?
set -e
[ "$invalid_source_status" -eq 2 ]
printf '%s\n' "$invalid_source_decision" | assert_json_fields 'error.code=INVALID_ARGUMENTS'

# The writer role authors one synthetic current failure in this project's own
# media volume. The CLI keeps its production read-only media mount throughout.
docker compose --project-name "$project_name" --profile maintenance build encode-worker
encode_fixture="$(docker compose --project-name "$project_name" --profile maintenance run --rm --no-deps --no-TTY \
  --user 0:0 --env RIP_DVD_SYNTHETIC_KEEP_FIXTURE=1 --entrypoint node encode-worker --input-type=module <<'JAVASCRIPT'
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chownSync, closeSync, constants, existsSync, fsyncSync, lstatSync, openSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createLegacySidecarDataAccess } from './apps/encode-worker/node_modules/@rip-dvd/data-access/dist/legacy-sidecars.js';
import { encodeOutputFilesystemIdentity } from './apps/encode-worker/node_modules/@rip-dvd/data-access/dist/index.js';
import { loadConfig } from './apps/encode-worker/node_modules/@rip-dvd/config/dist/index.js';
assert.equal(process.env.RIP_DVD_SYNTHETIC_KEEP_FIXTURE, '1');
const config = loadConfig();
assert.equal(config.mediaLibraryPath, '/media/movies');
// A CLI-first empty named volume can begin root-owned. Prepare only this
// isolated volume root, then author all fixture evidence as the runtime user.
chownSync(config.mediaLibraryPath, 1000, 1000);
process.setgid(1000); process.setuid(1000);
assert.equal(process.getuid(), 1000);
const access = createLegacySidecarDataAccess(config);
try {
  const drive = access.catalog.upsertOpticalDrive({ devicePath: '/dev/synthetic-installed-keep', isPresent: true });
  const fingerprint = 'sha256:' + 'c'.repeat(64);
  const disc = access.catalog.registerDetectedDisc({ opticalDriveId: drive.id, discKind: 'dvd', fingerprint,
    volumeLabel: 'SYNTHETIC_INSTALLED_KEEP', scanData: { schemaVersion: 2, contentId: fingerprint,
      titles: [{ number: 1, durationSeconds: 500, chapters: 1, audioStreams: [], subtitles: [] }] } });
  access.catalog.updateDetectedDiscStatus(disc.id, 'scanned');
  access.catalog.updateDetectedDiscStatus(disc.id, 'approved');
  const archive = access.catalog.createOriginalDiscArchive({ detectedDiscId: disc.id, discKind: 'dvd', archiveFormat: 'iso',
    archivePath: '/media/originals/synthetic-installed-keep.iso', fingerprint });
  const item = access.catalog.createMediaItem({ kind: 'movie', title: 'Synthetic installed Keep fixture' });
  const selection = access.catalog.createDiscSelection({ originalDiscArchiveId: archive.id, mediaItemId: item.id,
    sourceIdentity: { kind: 'dvd_title', titleNumber: 1 } });
  access.catalog.completeCatalogReview(archive.id,
    access.catalog.listOriginalDiscArchives({ ids: [archive.id] })[0].updatedAt, 'reviewed_with_selections');
  const profile = access.encodingProfiles.create({ key: 'synthetic-installed-keep', displayName: 'Synthetic installed Keep',
    mediaDomain: 'dvd_video', settings: { preset: 'Fast 480p30' } });
  const normalPath = join(config.mediaLibraryPath, 'synthetic-installed-normal.mkv');
  const job = access.encodeJobs.enqueue({ discSelectionId: selection.id, encodingProfileId: profile.id, outputPath: normalPath });
  const claim = access.encodeJobs.claimNext('synthetic-installed-keep-worker');
  assert.equal(claim?.id, job.id);
  const path = join(config.mediaLibraryPath, `synthetic-installed-failed-${claim.claimToken}.mkv`);
  const bytes = Buffer.from('synthetic complete failed encode');
  writeFileSync(path, bytes, { flag: 'wx', mode: 0o600 });
  for (const target of [path, config.mediaLibraryPath]) {
    const descriptor = openSync(target, constants.O_RDONLY | constants.O_NOFOLLOW);
    try { fsyncSync(descriptor); } finally { closeSync(descriptor); }
  }
  const metadata = lstatSync(path);
  access.encodeJobs.retainValidationFailedOutput(claim, { outputPath: path, filesystemIdentity: encodeOutputFilesystemIdentity(metadata),
    changeTimeMs: metadata.ctimeMs, failure: { schemaVersion: 1, reasonCode: 'output_validation_failed', phase: 'validation',
      retryability: 'after_action', diagnostic: 'Synthetic complete output failed duration validation.',
      evidence: { kind: 'duration', expectedSeconds: 500, observedSeconds: 10 } } }, { preserveReplacementAuthority: false });
  const failed = access.encodeJobs.listValidationFailedOutputs(job.id, { limit: 1 })[0];
  assert.equal(access.encodeJobs.find(job.id).status, 'failed'); assert.equal(existsSync(normalPath), false);
  process.stdout.write(JSON.stringify({ identity: `encode-output-v1.failed.${failed.id}`, validationIdentity: failed.id,
    jobId: job.id, sourceIdentity: failed.filesystemIdentity, byteSize: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }));
} finally { access.close(); }
JAVASCRIPT
)"
encode_mount_proof="$(docker compose --project-name "$project_name" --profile maintenance run --rm --no-deps --no-TTY \
  --env RIP_DVD_SYNTHETIC_KEEP_FIXTURE=1 --entrypoint node operator-cli --input-type=module <<'JAVASCRIPT'
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { loadConfig } from './apps/operator-cli/node_modules/@rip-dvd/config/dist/index.js';
assert.equal(process.env.RIP_DVD_SYNTHETIC_KEEP_FIXTURE, '1'); assert.equal(process.getuid(), 1000);
const config = loadConfig(), suffix = randomUUID();
const mediaProbe = join(config.mediaLibraryPath, `.synthetic-keep-ro-${suffix}`);
let code;
try { writeFileSync(mediaProbe, 'synthetic', { flag: 'wx', mode: 0o600 }); unlinkSync(mediaProbe); }
catch (error) { code = error.code; }
assert.equal(code, 'EROFS');
const dataProbe = join(dirname(config.databasePath), `.synthetic-keep-rw-${suffix}`);
writeFileSync(dataProbe, 'synthetic', { flag: 'wx', mode: 0o600 }); unlinkSync(dataProbe);
process.stdout.write(JSON.stringify({ readOnlyMedia: true, writableData: true, effectiveUid: process.getuid() }));
JAVASCRIPT
)"
printf '%s\n' "$encode_mount_proof" | assert_json_fields 'readOnlyMedia=true' 'writableData=true' 'effectiveUid=1000'
encode_identity="$(printf '%s' "$encode_fixture" | node --input-type=module -e 'let t="";for await(const c of process.stdin)t+=c;process.stdout.write(JSON.parse(t).identity)')"
encode_inspected="$(invoke encode-output inspect "$encode_identity")"
printf '%s\n' "$encode_inspected" | assert_json_fields \
  "artifact.identity=$encode_identity" 'artifact.state=validation_failed' 'artifact.encodeJob.status=failed' 'operatorInspection.status=not_acknowledged'
encode_preview="$(invoke encode-output keep-preflight "$encode_identity")"
encode_review="$(node --input-type=module - "$encode_fixture" "$encode_preview" <<'JAVASCRIPT'
import assert from 'node:assert/strict';
const expected = JSON.parse(process.argv[2]), preview = JSON.parse(process.argv[3]);
assert.equal(preview.eligible, true); assert.deepEqual(preview.blockers, []);
assert.equal(preview.current.artifactIdentity, expected.identity);
assert.equal(preview.current.validationIdentity, expected.validationIdentity);
assert.equal(preview.current.fileIdentity, expected.sourceIdentity);
assert.equal(preview.completeWrite.sha256, expected.sha256);
assert.equal(preview.normalDestination.status, 'absent'); assert.equal(preview.normalDestination.normalOutput, null);
process.stdout.write(JSON.stringify({ validationIdentity: expected.validationIdentity, previewToken: preview.previewToken, acknowledged: true }));
JAVASCRIPT
)"
encode_kept="$(invoke encode-output keep "$encode_identity" --key synthetic-installed-keep --json "$encode_review")"
encode_replay="$(invoke encode-output keep "$encode_identity" --key synthetic-installed-keep --json "$encode_review")"
node --input-type=module - "$encode_kept" "$encode_replay" "$encode_fixture" <<'JAVASCRIPT'
import assert from 'node:assert/strict';
const kept = JSON.parse(process.argv[2]), replay = JSON.parse(process.argv[3]), expected = JSON.parse(process.argv[4]);
assert.deepEqual(replay, kept); assert.equal(kept.kept.artifactIdentity, expected.identity);
assert.equal(kept.kept.validationIdentity, expected.validationIdentity);
JAVASCRIPT
encode_stale_review="$(printf '%s' "$encode_review" | node --input-type=module -e 'let t="";for await(const c of process.stdin)t+=c;process.stdout.write(JSON.stringify({...JSON.parse(t),validationIdentity:"00000000-0000-4000-8000-000000000000"}))')"
set +e
encode_stale="$(invoke encode-output keep "$encode_identity" --key synthetic-installed-stale --json "$encode_stale_review")"
encode_stale_status=$?
set -e
[ "$encode_stale_status" -eq 2 ]
printf '%s\n' "$encode_stale" | assert_json_fields 'error.code=OUTPUT_VALIDATION_CHANGED'
encode_export="$(invoke encode-output export "$encode_identity" --destination "$temporary_directory/caller-encode.mkv")"
node --input-type=module - "$temporary_directory/caller-encode.mkv" "$encode_fixture" "$encode_export" <<'JAVASCRIPT'
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
const expected = JSON.parse(process.argv[3]), exported = JSON.parse(process.argv[4]);
const bytes = readFileSync(process.argv[2]);
assert.equal(exported.artifact.identity, expected.identity); assert.equal(exported.artifact.type, 'canonical_encode_output');
assert.equal(exported.artifact.state, 'validation_failed'); assert.equal(exported.destination, process.argv[2]);
assert.equal(exported.provenance.encodeJobId, expected.jobId); assert.equal(exported.byteSize, expected.byteSize);
assert.equal(exported.sourceIdentity, expected.sourceIdentity);
assert.equal(bytes.length, expected.byteSize); assert.equal(createHash('sha256').update(bytes).digest('hex'), expected.sha256);
assert.equal(statSync(process.argv[2]).mode & 0o777, 0o600);
JAVASCRIPT
encode_after="$(invoke encode-output inspect "$encode_identity")"
node --input-type=module - "$encode_after" "$encode_kept" <<'JAVASCRIPT'
import assert from 'node:assert/strict';
const inspected = JSON.parse(process.argv[2]), kept = JSON.parse(process.argv[3]);
assert.equal(inspected.kept.id, kept.kept.id); assert.equal(inspected.artifact.encodeJob.status, 'failed');
assert.equal(inspected.operatorInspection.status, 'not_acknowledged'); assert.deepEqual(inspected.operatorInspection.receipts, []);
JAVASCRIPT
printf 'Installed CLI Keep, replay, stale rejection and canonical caller export passed.\n'

# Exercise successful rendition admission through the installed executable,
# using actual compatible and incompatible synthetic media in the service namespace.
for rendition_variant in compatible subtitles; do
rendition_fixture="$(docker compose --project-name "$project_name" --profile maintenance run --rm --no-deps --no-TTY --entrypoint node -e RIP_DVD_SMOKE_RENDITION_VARIANT="$rendition_variant" operator-cli --input-type=module <<'JAVASCRIPT'
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, writeFileSync } from 'node:fs';
import { createLegacySidecarDataAccess } from './apps/operator-cli/node_modules/@rip-dvd/data-access/dist/legacy-sidecars.js';
import { encodeOutputFilesystemIdentity } from './apps/operator-cli/node_modules/@rip-dvd/data-access/dist/index.js';
import { loadConfig } from './apps/operator-cli/node_modules/@rip-dvd/config/dist/index.js';
const variant = process.env.RIP_DVD_SMOKE_RENDITION_VARIANT;
if (!['compatible', 'subtitles'].includes(variant)) throw new Error('Unknown synthetic rendition variant');
const config = loadConfig();
const access = createLegacySidecarDataAccess({ databasePath: config.databasePath });
try {
  const drive = access.catalog.upsertOpticalDrive({ devicePath: `/dev/synthetic-rendition-${variant}`, isPresent: true });
  const fingerprint = 'sha256:' + createHash('sha256').update(`synthetic-installed-rendition-${variant}`).digest('hex');
  const disc = access.catalog.registerDetectedDisc({ opticalDriveId: drive.id, discKind: 'dvd', fingerprint, volumeLabel: 'SYNTHETIC_RENDITION', scanData: { schemaVersion: 2, contentId: fingerprint, titles: [{ number: 1, durationSeconds: 1, chapters: 1, audioStreams: [], subtitles: [] }] } });
  access.catalog.updateDetectedDiscStatus(disc.id, 'scanned'); access.catalog.updateDetectedDiscStatus(disc.id, 'approved');
  const archive = access.catalog.createOriginalDiscArchive({ detectedDiscId: disc.id, discKind: 'dvd', archiveFormat: 'iso', archivePath: `/data/synthetic-rendition-${variant}.iso`, fingerprint });
  const item = access.catalog.createMediaItem({ kind: 'movie', title: 'Synthetic rendition smoke film' });
  const selection = access.catalog.createDiscSelection({ originalDiscArchiveId: archive.id, mediaItemId: item.id, sourceIdentity: { kind: 'main_feature' } });
  access.catalog.completeCatalogReview(archive.id, access.catalog.listOriginalDiscArchives({ ids: [archive.id] })[0].updatedAt, 'reviewed_with_selections');
  const profile = access.encodingProfiles.create({ key: `synthetic-rendition-smoke-${variant}`, displayName: 'Synthetic rendition smoke', mediaDomain: 'dvd_video', settings: { preset: 'Fast 480p30' } });
  const path = `/data/synthetic-rendition-source-${variant}.mkv`;
  const queued = access.encodeJobs.enqueue({ discSelectionId: selection.id, encodingProfileId: profile.id, outputPath: path });
  const args = ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=24', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000'];
  if (variant === 'subtitles') {
    writeFileSync('/data/synthetic-installed-captions.srt', '1\n00:00:00,100 --> 00:00:00,900\nSYNTHETIC CAPTIONS\n');
    args.push('-i', '/data/synthetic-installed-captions.srt');
  }
  args.push('-map', '0:v:0', '-map', '1:a:0');
  if (variant === 'subtitles') args.push('-map', '2:s:0', '-c:s', 'srt', '-metadata:s:s:0', 'language=eng');
  args.push('-t', '1', '-c:v', variant === 'compatible' ? 'libx264' : 'mpeg2video', '-pix_fmt', 'yuv420p', '-c:a', variant === 'compatible' ? 'aac' : 'ac3');
  if (variant === 'compatible') args.push('-profile:v', 'high', '-level:v', '4.1', '-profile:a', 'aac_low');
  execFileSync('ffmpeg', [...args, path], { stdio: 'pipe' });
  const claim = access.encodeJobs.claimNext('synthetic-rendition-smoke-worker');
  if (!claim || claim.id !== queued.id) throw new Error('Expected synthetic rendition claim');
  const cleanup = access.encodeJobs.registerPartialCleanup(claim, { publicationPending: true });
  const publication = access.encodeJobs.beginPublicationMutation(claim, cleanup);
  const completed = access.encodeJobs.completePublishedClaim(claim, publication, () => true, { publishedOutputValidation: { result: 'passed', filesystemIdentity: encodeOutputFilesystemIdentity(lstatSync(path)), completeness: 'complete' } });
  access.encodeJobs.completePartialCleanup(publication);
  process.stdout.write(JSON.stringify({ identity: `encode-output-v1.published.${completed.id}` }));
} finally { access.close(); }
JAVASCRIPT
)"
rendition_identity="$(printf '%s' "$rendition_fixture" | node --input-type=module -e 'let t="";for await(const c of process.stdin)t+=c;process.stdout.write(JSON.parse(t).identity)')"
export RIP_DVD_BROWSER_RENDITIONS_ENABLED=true
rendition_availability="$(invoke encode-output rendition-availability "$rendition_identity")"
if [ "$rendition_variant" = compatible ]; then
  printf '%s\n' "$rendition_availability" | assert_json_fields 'available=true' 'conversion.kind=stream_copy_remux'
else
  printf '%s\n' "$rendition_availability" | assert_json_fields 'available=true' 'conversion.kind=h264_aac_transcode' 'conversion.subtitles=omitted'
fi
rendition_review="$(printf '%s' "$rendition_availability" | node --input-type=module -e 'let t="";for await(const c of process.stdin)t+=c;process.stdout.write(JSON.stringify({reviewToken:JSON.parse(t).reviewToken}))')"
rendition_request="$(invoke encode-output request-rendition "$rendition_identity" --key "synthetic-installed-rendition-$rendition_variant" --json "$rendition_review")"
printf '%s\n' "$rendition_request" | assert_json_fields 'status=queued' "source.identity=$rendition_identity" 'media=null'
rendition_replay="$(invoke encode-output request-rendition "$rendition_identity" --key "synthetic-installed-rendition-$rendition_variant" --json "$rendition_review")"
[ "$rendition_replay" = "$rendition_request" ]
rendition_id="$(printf '%s' "$rendition_request" | node --input-type=module -e 'let t="";for await(const c of process.stdin)t+=c;process.stdout.write(JSON.parse(t).id)')"
rendition_state="$(invoke encode-output inspect-rendition "$rendition_id")"
[ "$rendition_state" = "$rendition_request" ]
if [ "$rendition_variant" = subtitles ]; then
  burned_availability="$(invoke encode-output rendition-availability "$rendition_identity" --json '{"burnSubtitleIndex":2}')"
  printf '%s\n' "$burned_availability" | assert_json_fields 'available=true' 'conversion.subtitles=burned_in' 'conversion.burnedSubtitle.sourceIndex=2'
  burned_review="$(printf '%s' "$burned_availability" | node --input-type=module -e 'let t="";for await(const c of process.stdin)t+=c;process.stdout.write(JSON.stringify({reviewToken:JSON.parse(t).reviewToken,burnSubtitleIndex:2}))')"
  burned_request="$(invoke encode-output request-rendition "$rendition_identity" --key synthetic-installed-burned --json "$burned_review")"
  printf '%s\n' "$burned_request" | assert_json_fields 'status=queued' 'conversion.subtitles=burned_in' "source.identity=$rendition_identity"
  [ "$(invoke encode-output request-rendition "$rendition_identity" --key synthetic-installed-burned --json "$burned_review")" = "$burned_request" ]
  burned_id="$(printf '%s' "$burned_request" | node --input-type=module -e 'let t="";for await(const c of process.stdin)t+=c;process.stdout.write(JSON.parse(t).id)')"
  [ "$burned_id" != "$rendition_id" ]
  [ "$(invoke encode-output inspect-rendition "$burned_id")" = "$burned_request" ]
fi
done
printf 'Installed CLI remux, conversion, subtitle choice, inspection and replay passed.\n'
