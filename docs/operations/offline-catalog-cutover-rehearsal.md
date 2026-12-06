# Rehearse the offline Disc Catalog cutover

Use disposable Docker volumes with synthetic media before scheduling the
maintenance window. Pin a staging release that supports legacy Catalog Review,
Disc Records and Disc Identification. Pin a candidate that supports offline
`legacy-catalog-migration plan` and `apply`. Each release needs its own
deployment tools, web, workers and operator CLI, built from the same commit.

## Build and run

Use the repository's pinned Node.js version and a Linux Docker engine with
local ext-backed Docker volumes for Archive Image Ownership. From this
checkout, set `prior` and `candidate` to the two full, reviewed commit IDs.
Export the tracked source of each release to its own build directory.

```sh
build_root=$(mktemp -d)
for revision in "$prior" "$candidate"; do
  mkdir "$build_root/$revision"
  git archive --output "$build_root/$revision.tar" "$revision"
  tar -xf "$build_root/$revision.tar" -C "$build_root/$revision"
  for target in deployment-tools web archive-worker encode-worker notification-worker operator-cli; do
    docker build --file "$build_root/$revision/docker/runtime.Dockerfile" \
      --target "$target" --label "org.opencontainers.image.revision=$revision" \
      --tag "rip-dvd-cutover-$target:$revision" "$build_root/$revision"
  done
done

node scripts/smoke-offline-cutover.mjs "$prior" "$candidate"
```

The rehearsal checks the image labels and runs the corresponding image IDs.
It creates uniquely named volumes for SQLite, backups, Originals and
published media. It uses no host bind mounts, optical devices or published
ports. The containers have no external network access. The script prints the
label for its containers and volumes and removes them when the run finishes
or a check fails.

## Go or no-go

1. Close operator admission and let in-flight requests finish. Check Deployment
   Readiness and settle queued work and claims. Use the existing Recovery
   Stop and reconciliation rules for Archive Image Ownership and source
   helpers. Wait for publication and other file writers to finish. The
   rehearsal demonstrates the stop gate with a queued Encode Job and cancels
   it before starting the workers. It checks a held Archive Image Ownership
   lock and waits for a synthetic helper to close its file descriptors.
2. Stop web and all workers. Stop standalone CLI and maintenance writers and
   verify their exit. Check the containers and processes with access to the
   SQLite, Originals and media volumes. If a helper or open writer remains,
   postpone the cutover. Take a SQLite backup after shutdown. Verify its
   mode is `0600` and run `integrity_check` and `foreign_key_check`.
3. Revoke the prior release's access to the database before granting access
   to the candidate's maintenance processes. Apply the candidate schema,
   review the migration plan, then apply the
   reviewed units. If interrupted, keep the runtimes stopped and inspect the
   plan before resuming. Match the applied outcomes against the dry run.
   Check retained legacy rows and published file digests, SQLite integrity
   and foreign keys, and the candidate data location used for the artwork
   cache.
4. Record a go decision only after offline verification passes. Start the
   matched web and workers and invoke the matching CLI. Check image identity,
   health, worker readiness and replacement reads before reopening operator
   access. Recheck that the prior release has no attachment to the live data
   volume. The rehearsal removes the stopped prior containers and uses the
   same volume for migration and startup. It verifies existing Archive Image
   Ownership and starts the old CLI only against a separate legacy copy.

## Recovery decision

- **Offline verification fails before startup.** Keep the candidate offline.
  Verify the legacy backup again and restore it to a fresh SQLite file. Keep
  the current database and its sidecars together before replacing the file
  set in the existing data directory. Preserve that directory and Originals
  so their Archive Image Ownership identities remain valid. Start the matched
  prior release and check ownership, Catalog Review, settings, job history and
  published bytes. The rehearsal injects a failed mapping check and verifies
  this path before rerunning migration on the restored database.
- **A replacement write committed or may have committed.** Treat replacement
  startup as the point after which writes are possible. Stop the affected
  writers and preserve the current database, Originals and published files.
  Restart or repair with a compatible release. Confirm the durable outcome
  before replaying the mutation with its original key and input. The rehearsal
  exercises both an acknowledged Catalog write and a process killed after
  commit, before any response bytes are sent. It checks the saved receipt,
  the revision after restart and the revision history after replay.

The rehearsal compares the migration forecast to the installed CLI and HTTP
reads, checks that retired requests and stale Encode Job inputs cannot write,
and exercises artwork recovery and ordinary intake on the migrated database.
Use the [release qualification checklist](disc-intake-release-qualification.md)
for the full retirement inventory, the browser checks and visual approval.

[Approved cutover and recovery decision](https://github.com/pmaidens/rip-dvd/issues/561#issuecomment-7362548088)
