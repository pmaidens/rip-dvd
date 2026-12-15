# DVD recovery handoff

A marked DVD Archive Job stages its ISO, checkpoint manifests and recovery
journal on dedicated local storage. The initial save records the working
archive and its Archive Recovery. The final publication uses the same archive
ID. A clean first pass or a completed Archive Recovery queues publication. For
a damaged image with unresolved sectors, Stop the Recovery, wait for it to
settle, then choose **Finish and publish with remaining gaps**. Finish binds the
operator's decision to the stopped attempt and current checkpoint. Resume and
new reconciliation requests are blocked once Finish is recorded.

```sh
rip-dvd inspect archive-recoveries <recovery-id>
rip-dvd archive-recovery finish <recovery-id> --key <uuid> \
  --attempt-id <attempt-id> --checkpoint-digest <sha256>
```

The same action is available on the archive artifact card. Archive Recovery
inspection reports whether publication is recovering, pending, awaiting a
retry or cleanup, or published. The archive-saved notification is queued in the
final publication transaction for staged archives.

## Storage and admission

Use the optional `compose.dvd-recovery-scratch.example.yaml` alongside the
normal Compose files. Set `RIP_DVD_RECOVERY_SCRATCH_HOST_PATH` to the root of a
dedicated local ext filesystem. The recovery worker checks the mount in its own
namespace. Compose refuses to create a missing bind source. Keep the database
on the existing local data volume and configure the Originals Library on the
final NFS filesystem. The Encode Worker uses a read-only scratch mount for
Damage Preview generation and restart reconciliation while Recovery is staged.

Scratch admits one working DVD at a time. The worker checks available space
for the inspected image size, the undo journal, the checkpoint evidence
allowance and 1 GiB of headroom before reserving scratch. Each recovery batch
rechecks available headroom before writing. A retained job or failed
publication keeps the slot busy, including through restarts. The worker
reports a missing mount, retained work or insufficient capacity as a storage
block. Existing archive files and retained state require the same operator
care as other originals and recovery evidence.

The scratch reservation records the job ID before SQLite grants the claim.
An empty reservation with no claimed job can be cleared after restart. If the
worker stops before an initial checkpoint and leaves no image, it can resume
the claimed job once the same inspection and drive are current. An interrupted
initial copy with retained bytes still needs operator attention. Cancel the
request and wait for its job to become aborted. Then move the partial files
and any job evidence off scratch for safekeeping. The worker releases the empty
reservation, and a newly admitted request can start a fresh initial copy.
Once the initial publication intent exists, the worker replays that intent
without reading the disc again.

## Copy, verify and commit

1. The worker holds the existing exclusive archive ownership and verifies the
   settled local checkpoint against SQLite. No outstanding journal may be
   present. It synchronizes destination-side intent before copying.
2. The worker streams the ISO into a staging file on NFS, synchronizes the
   file and directory, and verifies its entire SHA-256 and accepted length
   against the local image. The destination binding records the NFS export and
   file identity, local image identity, SHA-256, the accepted extent and the exact checkpoint. Original
   manifests and recovery reads retain their digests and local provenance.
3. The worker installs the image via a no-overwrite hard link and synchronizes
   the Originals Library. It installs the checkpoint and verifies the
   destination image identity and full manifest chain. The current manifest
   carries the complete unresolved sector map, including the difference
   between skipped and individually failed sectors.
4. A SQLite transaction with full synchronization records the destination path,
   the binding digest and the notification. The worker then verifies the
   destination again before removing the destination staging link, local image
   and disposable evidence. The retained database record tracks local cleanup
   until it is complete.

Replay uses the same archive ID, verifies the same binding and finishes pending
steps. An interrupted candidate can be copied again from the same local
checkpoint. A verified staging image can also be rebuilt while the final
archive path and checkpoint pointer are both vacant. An occupied destination is
accepted only when it is the verified destination inode for that intent. Storage failures or conflicts retain the
local source and evidence. Leave both sides in place while the Archive Worker
retries, or restore the missing mount before restarting the worker. A damaged
or missing committed destination blocks cleanup and requires investigation.
Recovery mutations use the same scratch mount that passed startup storage
preflight. Restart the worker to qualify a replacement scratch mount.

## Rollout

The [DVD recovery rollout contract](https://github.com/pmaidens/rip-dvd/issues/391)
still controls new-format admission. Before opening admission, qualify atomic
writes and ownership on the dedicated scratch mount, and qualify file and
directory synchronization, no-overwrite links, and interrupted copy and replay
on the target NFS export. Verify that the destination binding survives NFS
reconnect and remount. Test the complete healthy-disc workflow through final
archive reads and encoding on the supported host. Encoding, archive audit and
structural verification still need to read the final ISO using its NFS
ownership and file identity before that gate can pass. Use a quiescent cutover and the coordinated database, CLI, web and worker
deployment described in the rollout contract. Existing retained legacy rescue state stays with its original
workflow.
