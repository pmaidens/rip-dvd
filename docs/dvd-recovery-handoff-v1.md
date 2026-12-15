# DVD recovery handoff

A marked DVD Archive Job writes its partial ISO and recovery evidence directly
to the hidden `.dvd-staging/` directory on the configured Originals Library NFS
export. A clean first pass or completed Recovery queues publication. For a
damaged image with unresolved sectors, stop Recovery, wait for it to settle,
then choose **Finish and publish with remaining gaps**. Finish binds the
operator's decision to the stopped attempt and current checkpoint.

```sh
rip-dvd inspect archive-recoveries <recovery-id>
rip-dvd archive-recovery finish <recovery-id> --key <uuid> \
  --attempt-id <attempt-id> --checkpoint-digest <sha256>
```

Start in **Disc intake** to follow the first pass. Open **View Original Disc
Archive** to stop or resume Recovery, check the disc, or review the recorded
checkpoint. Under **Originals Library publication**, use **Finish and publish
with remaining gaps** when you are done retrying. The same section shows a
queued publication, a retry, cleanup, or the final Published state.

After ejecting the disc, reopen unresolved Recovery and pending publication
from **Previous discs**. From **Archive Review**, choose **Manage Archive
Recovery** to open the same archive details. The archive-saved notification
is queued in the final publication transaction.

## Storage and restart

Mount the Originals Library over NFS with write access for the Archive Worker.
Keep SQLite and archive writer locks on local storage. Read-side services use
their existing Originals Library mount for staging evidence and published files.
The Archive Worker checks the export and staging directory in its own mount
namespace.

Staging admits one working DVD at a time. The worker checks free space for the
inspected image, recovery evidence, undo journal and 1 GiB of headroom before
claiming the job. Retained work keeps the slot busy. Each recovery write also
checks headroom.

During the first pass, the worker syncs the ISO and saves a checkpoint about
every 64 MiB. The checkpoint binds the prefix checksum and gap map to the job,
disc, export and staged file. After a crash, the worker verifies the saved
prefix on NFS, discards bytes past that checkpoint and continues optical reads
at the verified offset. If the checkpoint or prefix fails verification, the
worker retains the partial and reports the failure. A fresh job can reread the
disc after the retained work has been cancelled and moved aside. Once the
initial publication intent exists, replay proceeds from that intent.

Gap recovery syncs an undo journal before writing the affected DVD sector.
If the worker stops before advancing the checkpoint, reconciliation restores
and verifies the previous bytes. If the checkpoint advanced, reconciliation
verifies the committed bytes and finishes projecting that checkpoint.

## Publication

1. The worker checks the settled checkpoint and writes a binding containing the
   full ISO checksum, accepted extent, NFS export and file identity. It
   preserves the original evidence manifests and unresolved-sector map.
2. The worker verifies the staged ISO, creates a no-overwrite hard link at the
   final archive path, and syncs the library and checkpoint evidence. The final
   path names the same verified file.
3. After validating the final file and checkpoint, the worker commits the
   archive path, binding digest and notification in SQLite with full
   synchronization. It then removes the staging links and disposable evidence.

Replay verifies the same binding and finishes publication or cleanup. A
conflicting destination or failed verification retains the staged work for
retry. A changed or missing committed destination blocks cleanup.

## Rollout

New-format admission remains closed under the
[DVD recovery rollout contract](https://github.com/pmaidens/rip-dvd/issues/391).
Qualify sync, hard links, writer exclusion, reconnect and remount on the target
export using disposable work. Exercise real optical reads, recovery,
publication and final archive reads before opening admission. Encoding,
archive audit and structural verification still need final NFS read support
and qualification. Use the coordinated database, CLI, web and worker deployment
described in the rollout contract.
