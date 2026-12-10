# Movie and TV Cataloging and Archive Review contracts

This specification defines the replacement interfaces for
[shared Movie and TV Cataloging and Archive Review](https://github.com/pmaidens/rip-dvd/issues/299).
The route and command names below are for the replacement contract. The current
operator guide and capability inventory continue to describe the shipped adapters.

## Ownership and entry points

| Workflow | Durable target | Owns | Browser destination |
| --- | --- | --- | --- |
| Cataloging | Disc Record ID | Candidate dispositions, draft, current completed Disc Catalog revision and prior revisions | `/catalog/discs/<discRecordId>` |
| Archive Review | Original Disc Archive ID | Saved-source evidence, compatibility bindings, review decisions and their history | `/discs/archives/<archiveId>/review`, linked from saved archive details |

Cataloging receives the saved Disc Identification, its subject revision, any known
Season and Release context, and Disc Inspection title evidence for that Disc
Record. **Start Cataloging**, **Resume Cataloging**, and **View Disc Catalog** use
the same destination. Missing identification links back to Disc Identification.
An edit stays on the original durable record after physical removal or replacement.
Returning to intake shows the drive's current contents and follows the accepted
focus return rule. Release reads and saves use the intake Release operations
during or after Cataloging. A membership change preserves the title draft, and
only explicit membership edits change the package. A printed disc number change
alone leaves Cataloging progress intact.

Cataloging can finish before or after Archiving. Archiving keeps its existing
admission rules. A newly saved archive can reuse the completed Disc Catalog
subject to its own playback compatibility. Archive Review opens as soon as the
durable archive exists and reports missing Cataloging, binding and evidence
separately. Encoding admission is a separate operation.

[Disc Identification](https://github.com/pmaidens/rip-dvd/issues/559#issuecomment-7247262438) ·
[Release and durable editing](https://github.com/pmaidens/rip-dvd/issues/560#issuecomment-7258380038) ·
[Intake projections and adapters](https://github.com/pmaidens/rip-dvd/issues/545#issuecomment-7260939620)

## Shared application interfaces

Keep two application modules with thin HTTP and JSON CLI adapters over each.
The **Disc Catalog** module owns inspection-layout selection, draft saves,
proposal acceptance and completion. It dispatches to separate Movie and TV
implementations. The **Archive Review** module owns saved-source binding,
decision availability and reviewed writes. A shared encoding-readiness
operation combines the current completed revision, archive-local evidence and
existing admission rules. Cataloging needs neither an archive filesystem adapter
nor an encoding callback. Archive Review has no operation to edit an Episode.
Use the existing shared data-access transaction and read snapshot facilities.
Keep provider and archive-image adapters behind their existing seams.

New JSON responses carry `schemaVersion: 1`. IDs, cursors, revisions and preview
tokens are opaque unless a field is explicitly numeric. The CLI normalizes its
positional target and `--key` into the same input as the HTTP path and body. Use
one structured input source (`--json`, `--stdin`, or `--file`) where a command
takes an object. Reject conflicting targets or key representations and unknown
fields. Keep existing trusted web admission and structured CLI failure behavior.

Mutations take a client `mutationKey`, typed target and expected facts. Resolve
same-key/same-input replay before evaluating current admission, and store the
committed result with the write. Changed payloads for the same key return
`MUTATION_KEY_CONFLICT`. Check revisions and consequential previews in the same
transaction as the write. A stale response includes current safe facts, reason
codes and the affected IDs. HTTP uses 400 for malformed input, 404 for unknown
targets, and 409 for stale facts, unavailable actions and key conflicts. CLI
returns the same reason codes and structured details with its existing
nonzero-exit conventions. After a lost response, retry with the same key and
input or inspect the original target. Older committed outcomes remain readable
by their durable IDs through these interfaces.

## Disc Catalog reads and writes

`show` returns `discRecordId`, current identification, `identificationRevision`,
the recorded `layoutRevision` and inspection title evidence, `draftRevision`,
`completedRevisionId`, review-required mappings, distinct action availability,
and linked saved archives. Report Cataloging state as `not_started`, `draft`,
`completed` or `needs_mapping_review`. Include both draft and completed
references during a correction. Revision and history reads return immutable
revisions with their disposition and migration provenance. Preserve prior
mapping IDs and recorded metadata references for history.

`list` filters by `state: draft | completed | needs_mapping_review`, optional
query and cursor. Use stable submission or completion order with an ID
tie-breaker and report cursor invalidation if its membership or order changes.
Bound each collection at 20 by default and 100 per page. Child collection
cursors bind to the target, collection and relevant revision. A workspace
projection includes counts and a paged roster with separate known coverage,
so page size can never be mistaken for the Season's episode count. Reads use a
consistent snapshot and expose incomplete or unavailable evidence as such.

`suggest` returns a typed Movie or TV result with `status: proposed |
needs_review | unavailable`, a proposal reference when available and
per-title evidence and alternatives. It uses the accepted Disc Identification.
Selecting a different work goes through Disc Identification rather than silently
changing the saved subject in Cataloging. Provider lookups are bounded and take
place outside write transactions. A proposal reference binds the intended
subject, layout, draft and applicable local roster revisions and the exact
proposed edits. A proposal or refresh changes no accepted values by itself.

The TV suggestion adapter returns an acceptance object when the inspected
titles and Season Roster support routine completion. Submit that object with
a mutation key to `POST C/tv` or pass it as structured input to
`disc-catalog save-tv`. The suggestion includes placement alternatives. The
Season workspace shows the recorded proposal evidence and review questions.

Both write variants accept `intent: save_draft | complete`, an `expected`
object containing `draftRevision`, `identificationRevision` and
`layoutRevision`, a list of explicit edits, and an optional accepted
`proposalRef`. A missing draft is represented by a null expected revision.
The first write can create an initial draft. Once a completed revision exists,
open an explicit correction draft before accepting further edits. Reopening
guards that completed revision and any existing draft.
Resolve an accepted proposal to its exact reviewed edits before applying
explicit overrides. The same edit set can complete in one confirmation.
An empty edit list can complete an already saved, resolved draft. A write covers
the entire batch in one transaction and returns the new draft or immutable
completed revision, affected IDs, remaining unresolved titles and next actions.
A mapper never queues an Encode Job. Bound the submitted edit set to 512 items
and retain the archive-side guards for existing mapped selections.
Before completing a correction that supersedes a completed mapping, preview
the affected bindings, outstanding work and future output names. Guard that
preview with the completed revision and the reviewed draft. The preview is
informational about jobs and files. Separate Archive Review and Encoding
operations retain authority over scheduling and publication.

A source in Cataloging refers to the inspected layout, with
`{ kind: "whole_title", layoutTitleId }` or, for Movie chapter mapping,
`{ kind: "chapter_range", layoutTitleId, chapterStart, chapterEnd }`. A layout
title reference belongs to one Disc Record and layout revision. Its display title
number is an observation. Chapter endpoints are positive and inclusive, within
the inspected title. Use existing supported default-angle semantics and expose
unsupported choices. Submitting a saved-archive title number in place of a
layout reference is invalid. A disposition is a mapped selection with a named
target, or a dismissal with the title reference, reason and manual or accepted
automatic provenance. `remove_disposition` takes the title and, when removing
one of several source slices, its mapping ID. It restores unresolved status
where no disposition remains. Automatic dismissals are visible and reversible.

### Movie write

- Use `kind: movie` and the Movie identified by the Disc Record. Typed mapped
  entries are `main_feature`, `trailer`, `bonus_feature` or `other`.
  The main feature uses a whole inspected title and
  `target: { identifiedMovie: true }`. Resolve or materialize that selected
  Movie as a local Media Item in the draft transaction. Extras may use a whole
  title or an inclusive chapter range and use `target: { mediaItemId }` for
  an existing compatible Media Item or `target: { createExtra: { title } }`
  to create the declared role under the Movie. Preserve explicit Media Item reuse,
  manual title and chapter choices, labels and the displayed coverage for
  intentional overlaps. Require explicit review of intentional overlaps.
- Preserve the automatic Movie path as one confirmation when the identified
  Movie and inspected layout clearly support one feature and the remaining
  candidates have reviewed dispositions. Runtime or longest title may propose
  a feature. Saved-source playback is determined later. Unknown content remains
  available for manual review and named extras. Extras-only discs can complete
  with named extras and dispositions, without inventing a feature. A second
  plausible feature needs review. Multi-feature proposal automation is deferred.

### TV write and Season workspace

- Use `kind: tv_show` and the identified TV Show. The pass targets one Season.
  Its `season` is either `{ seasonId, expectedRosterRevision }` or
  `{ seasonNumber, create: true }` under that Show. With no known Season, the
  operator selects one or confirms a new Season before placing Episodes.
  Materialize a confirmed Show as a local Media Item if required. A Season
  reference in a read selects the roster to display. It does not change
  identification or reassign any title. Workspace reads include up to 100
  numbered local Seasons for quick selection. A Season number can select any
  Season, including Specials at number zero.
- Optional `rosterChanges` explicitly adopts a reviewed TMDB roster or reviewable
  snapshot diff (`snapshotRef` and accepted entry IDs), or creates verified
  manual entries (`clientRef`, `episodeNumber`, name or explicit
  `acceptNumberedPlaceholder: true`). Names and numbers imported together are
  one confirmation, and accepted roster entries get durable Episode Media Item
  IDs even if they lack a disc mapping. Match provider identity separately from
  approved numbering. An accepted snapshot entry can carry a verified local
  name and number override for initial adoption, keyed by the snapshot entry ID.
  Keep effective local values separate from normalized
  snapshots with provider identity, locale, order and fetch/expiry provenance.
  TMDB's standard roster is the only automatic numbering input. Existing local
  numbers and overrides win, and DVD order is placement evidence. A refresh
  proposes changes without making them effective. Provider gaps or an outage
  support verified manual entries. Unknown Episode identity stays unresolved.
- An Episode disposition references `{ episodeId }` or, within the same
  transaction, a newly accepted roster entry ID or `clientRef`. It maps one
  whole title to one Episode in the active Season and can carry its own `label`.
  Named extra mappings use role `trailer`, `bonus_feature` or `other` and
  the same exclusive target shape as a Movie extra under the active TV Show
  or Season. Dismissals are a separate edit. Check title coverage and
  reject duplicate Episode mapping on the same disc in the first release. An
  Episode mapped on another disc remains selectable as an alternate source.
  Enforce parent and number uniqueness in storage and on every Media Item write.
  Conflicting metadata or references reject the batch with affected IDs.
- Workspace reads return each Episode's effective code, name, placeholder and
  provenance, current-disc mapping or reviewed proposal, other-disc mappings
  and missing or uncertain coverage as separate facts. Count other-disc
  coverage once per Episode from current completed revisions. Keep draft and
  proposed coverage distinguishable from that count. Catalog coverage alone
  never implies archive or encode readiness. Proposals use inspected
  evidence and the roster. Never infer DVD order solely from a missing DVD
  group or the highest existing Episode number. Keep the evidence, any
  ambiguity and accessible manual mapping choices in the projection.
- A saved pass updates the same Disc Catalog draft by title reference. Reads
  for another Season show the unresolved titles and retain earlier mappings in
  their own Season. The final pass can finish only when all candidates across
  the disc have a mapped or dismissed disposition. Keep unsupported combined
  Episodes and assembled sources visible as unresolved. A finished revision
  with only dismissals confers no new encoding eligibility.
- Removing a disposition leaves that title unresolved in the saved draft.
  Subsequent suggestions leave it available for a manual disposition.

Shared Episode details use an explicit Media Item edit with the row revision,
preview of affected links and future naming consequences. It changes the shared
Episode even if another Disc Record uses it. Changing a title mapping edits only
the target Disc Catalog. On Show or Season correction keep the prior dispositions
visible and require review of those whose Episode identity no longer fits.
Equal Season or Episode numbers cannot justify carrying a mapping forward.
Reopening creates a correction draft with the completed revision still current.
Future jobs use a newly completed mapping once that archive's revalidation
succeeds. Historical Encode Job inputs and published outputs keep their
recorded references and names. Corrections never implicitly move or replace a
file.

[TV domain model](https://github.com/pmaidens/rip-dvd/issues/298#issuecomment-7332367480) ·
[Option B review](https://github.com/pmaidens/rip-dvd/issues/296#issuecomment-7332865489) ·
[ADR 0014](../adr/0014-keep-episode-identity-separate-from-disc-placement.md)

## Saved DVD rescue evidence

Use Archive Review on the published Original Disc Archive, including before
Cataloging, to preview and record `record_saved_rescue`. It requires the
legacy publication job and request, the original retained sidecar text, and
the ISO and sidecar SHA-256 values from the same publication receipt. The saved file must match the receipt's
extent and SHA-256. The sidecar must account for every sector in that extent
and agree with its unreadable sector and area counts. Marked sectors must
contain the zero fill written by the rescue reader. For a corrected extent,
the saved archive must record the same verified end boundary. The keyed receipt
retains the map and playback inspection. Exact retries return the receipt. Prior receipts appear in committed outcomes history.
Archive Review checks the named file's identity and change timestamps on read.
A changed or unavailable file makes the receipt historical and removes current
mapping compatibility. A verified publication keeps its original ISO checksum
when new rescue evidence is submitted.

The saved ISO inspection proves a title with single-angle, single-program-chain
navigation and bounded chapter and cell references to the saved video objects.
It reports individual paths whose navigation cannot establish those facts.
A completed Catalog mapping also needs a link to the publication's original
inspection layout, matching chapter count, duration and stream IDs, and bounds
that fit the saved path. When more than one saved title matches that metadata,
Archive Review exposes the verified paths and requires an explicit
`bind_playback` decision. Preview the chosen title, angle and chapter range,
then commit with the preview token and acknowledgement. The Encode Job claim
uses the chosen title's inspection metadata along with its damage evidence and
any applicable prior approval. Each proved title and Catalog selection reports how
many unique mapped sectors overlap Unrecovered Source and whether the mapping
is complete for that angle and chapter range. The report includes up to
64 physical overlap ranges and an exact count of all overlapping sectors.
The map includes DVD navigation and the selected cells' multiplexed sectors.
A shared sector counts in every
selection that uses it. Partial mapping reports known overlap and unknown
impact together and omits the unique source sector total. Older receipts
without physical mappings still report unknown impact. A successful sample is
a Playback Observation.

For a proved selection with known overlap or incomplete mapping, preview
`accept_saved_rescue_title_damage` with its `mappingId` from `rescue.mappings`
and the operator's name in `operator`. Set `observedPlaybackDamage` to true
when the operator observed damage during playback. The full impact of
Unrecovered Source can still be unknown. Review the exact angle, chapter
range, saved ISO, and evidence receipt. Commit the same input with
`previewToken`, `acknowledge: true`, and `--key`. Archive Review retains
the decision in `committed-outcomes` history. Acceptance leaves Archive
Integrity and the Encode Job queue as they were.

After manual publication, the installed CLI can commit
`handoff_saved_rescue_approval` with the retained evidence and the operator's
prior explicit approval. The approval records the reviewed ISO and rescue
map SHA-256 values, the operator and the exact title, angle and inclusive
chapter bounds for each selection. The app verifies the publication and
saved navigation, then records the evidence and every decision in one keyed
write. The response supplies the rescue receipt and decision IDs for
`committed-outcomes` history. This works before Cataloging and for earlier
publications with the same required evidence. A matching recorded receipt
keeps its Playback Observation when the handoff omits it. When verified damage
mapping proves that an approved selection is unaffected, the handoff retains
the prior approval with a `not_required` outcome. Encoding uses the automatic
eligibility rules for that selection. [CLI handoff example](../../apps/operator-cli/README.md#record-approval-after-manual-publication)

An acceptance covers proved chapter selections within the reviewed bounds on
the same playback path and angle while the verified ISO and rescue evidence
remain current. Catalog edits preserve that coverage. A wider range or a
different path, angle, or evidence receipt requires applicable approval for
known overlap or incomplete mapping. Archive Review shows the current selection
alongside its reviewed bounds or explains the missing coverage.

Selections with complete mapping and zero overlap appear in the Encoding picker
and `encode-queue` as soon as the saved rescue and completed Catalog establish
the binding and the archive is open for review. These selections use their
source proof independently of any overlapping approval. When approvals for
different ranges cover the same binding, the range approved first remains
applicable. A later approval of that same range supersedes its earlier
decision. On upgrade, Rip DVD creates missing Disc Selections for already
completed Catalog revisions from the same saved review evidence. Pass the
binding and current completed revision to `encode-resolve`.
Use its `expectedSourceDecision` JSON with `--source-decision` when enqueueing
or requeueing. Enqueue, requeue, and worker claim check the current Catalog
binding, saved source, and eligibility. Claim verifies the ISO checksum.
The worker passes the verified ISO descriptor to the subtitle scan and
encode and checks the file throughout the read. For unaffected chapter
ranges, the subtitle scan uses the same preview count as the encode so a
single preview outside the selection cannot prevent it from starting.
The claim and output inspection retain the actual chapter range, source
evidence, and any covering acceptance alongside independent validation.
Complete validation failures follow the existing failed-output Keep rules.

To withdraw Title Damage Acceptance, use the decision ID from
`rescue.currentAcceptances` in Archive Review. Preview
`withdraw_saved_rescue_title_damage` with `acceptedDecisionId` and the
withdrawing operator's name in `operator`. Review the accepted selection and
affected Encode Jobs. Commit the same input with `previewToken`,
`acknowledge: true`, and `--key`. Commit rechecks the decision, saved source,
and affected work. If a job claims or the affected work changes before commit,
preview again. The keyed receipt appears in `committed-outcomes` history.

A queued job bound to the withdrawn decision stays queued and reports
`TITLE_DAMAGE_ACCEPTANCE_WITHDRAWN`. New requests for damaged or uncertain content require
current acceptance. Jobs with their own authority can claim normally.
A job already claimed can finish while its recorded source verifies.
Encode Output inspection retains the original decision.

## Archive Review and encoding admission

`show` returns the Original Disc Archive, its association outcome and durable
Cataloging link if known, exact evidence identity, applicable operations with
availability and reasons, current bindings, review state, and encoding readiness.
Expose committed evidence and historical records before Cataloging completes.
`list` supports pending and reviewed archive views, outcome, search, and cursor
with stable archive or review-event order and an ID tie-breaker. Current and
historical source reads are separately labelled. Use the shared intake history
paging bounds. History is filterable by legacy Disc Selection ID or by durable
binding, review decision, or revision ID, and links to existing Encode Job records.

| Saved-source state | Available behavior |
| --- | --- |
| Archive exists while Cataloging is absent or in draft | Inspect integrity, structure, source continuity, checkpoint and Recovery history. Read available raw and title assessment evidence subject to source guards. Archive-only and reopening use their applicable existing rules. Mapping-dependent actions report a missing completed Disc Catalog. |
| Current completed Disc Catalog and unresolved playback binding | Inspect the mapping and evidence, preview a candidate binding, and show the exact reason it remains unproved. No replacement, Title Damage Acceptance for that binding, or new encode follows from a candidate alone. |
| Compatible current binding | Review the concrete playback, damage evidence and any required decisions. Record decisions only under the evidence-format guards, including review-set, source ownership and checkpoint checks. |
| Correction draft, changed completed mapping, or new source checkpoint | A draft leaves the current completed revision and its eligible bindings in effect. On completion or checkpoint change, revalidate affected bindings and decisions. Preserve prior decisions and receipts in history. |

A playback binding refers to a particular archive, source revision or checkpoint,
completed Disc Catalog revision and mapping. For each mapped title or range,
resolve the archive's concrete title, inclusive chapter range if present, and
effective angle using the evidence applicable to that format. Use Title Identity
and its applicable evidence on checkpoint-based archives. A uniquely proved
renumbered playback path can bind automatically. The same metadata fingerprint,
runtime or title number supplies insufficient proof on its own. A reviewed
explicit binding can select a proved path. It cannot override incompatible or
indeterminate evidence or change how the source was authorized. Changing the
desired content returns to Cataloging. Checking one source never authorizes a
different saved source.

Archive Review exposes playback proof and source decision evidence through
the same archive playback read available to migration. For a checkpointed
source, a path must trace to the original copy's Title Identity evidence. A verified corrected extent uses
the same proof within its retained sectors.
When the original copy has unrecovered sectors, a valid initial Structural
Assessment must establish that filesystem, navigation and title enumeration
were readable. The review preview can select among exact paths the saved
source can address individually. Source decisions and prior binding evidence
remain available in `archive-review history --collection bindings`.

The correction completion preview compares the prior binding evidence with
the proposed paths on each saved archive. It also shows outstanding Encode
Jobs and suggested output names relative to the Media library. The preview
flags duplicate names for source qualification before scheduling. Output
reservation and collision checks still apply when requesting an Encode Job.

A source mutation guards `archiveReviewRevision`, `sourceRevision`,
`completedRevisionId` where applicable, and the checkpoint identity
`{ manifestId, revision, manifestDigest }` where applicable. For historical
formats without a checkpoint, use their stored source revision and evidence
guards and return a null checkpoint. A consequential preview binds the exact
target, request and reviewed evidence and returns `previewToken`,
`blockingReasons`, affected IDs and applicable acknowledgement requirement.
Commit repeats or references those exact inputs and acknowledges the preview
where required. Revalidate affected playback paths, review/assessment/acceptance
identities, Recovery or job conflicts and evidence inside the write transaction.
Acquire shared Archive Image Ownership for operations that verify image data
under the existing ownership rules. Provider lookups and unrelated filesystem
work stay outside the SQLite writer transaction.

- **Archive only and reopen.** Record immutable, source-scoped review history
  using the existing per-format choice guards. Archive only prevents fresh
  encoding from that source, without removing mappings or accepting damage.
  Reopening Archive Review does not reopen Cataloging or transfer an older
  damage decision to new evidence.
- **Title Damage Acceptance and withdrawal.** Keep the exact-set preview,
  concrete selected playback paths, explicit exclusions, operator, checkpoint,
  assessment and review-set identities. The acceptance request uses the preview
  token and the existing explicit acknowledgements. Withdrawal names the
  accepted decision and previews affected jobs; preserve serialization with
  claim and the current queued/running effects. Do not expire a decision merely
  because a draft was opened. On a changed completed binding, carry a decision
  forward only where exact scope and current evidence still satisfy its original
  guard. An incompatible or indeterminate binding cannot contribute eligibility.
- **Legacy review and explicit replacement planning.** Keep the applicable
  legacy source review confirmation and existing explicit corrected replacement
  capability on Archive Review. Preview exact predecessors, proved bindings,
  profiles, options and destination reservations. Commit only the reviewed
  subset under the existing gates. If a supported legacy review and replacement
  batch currently commit together, preserve that transaction inside Archive
  Review. Cataloging completion itself never requests replacement jobs.
- **Re-archive.** Retain the preview and save of the fresh-source mapping plan,
  followed by distinct preview and explicit acceptance. Both plan revisions,
  archive IDs, completed Catalog revisions, source evidence and proposed
  bindings are rechecked. Save alone changes neither source policy nor encode
  admission. Acceptance changes source policy and can request the explicitly
  reviewed replacement subset atomically where currently supported.

Fresh enqueue and operator-initiated re-encode must resolve the current completed
Disc Catalog and an eligible archive-local binding and pass the existing
format, review, ownership, Recovery, and profile/output guards. Preserve the
`dvd-recovery-evidence-v1` admission block independently of source readiness.
Creating a binding or recording Title Damage Acceptance cannot lift it.
Extend the existing encode request with `bindingId`, `completedRevisionId`
and the current `expectedSourceDecision` when required by the source format.
The application checks
that exact combination before scheduling and returns current readiness on stale
input. Already submitted jobs, their exact source claims, histories and outputs
keep their original references and existing execution guards. The approved
local Episode number and Season number drive TV output naming for future jobs.
Reuse the Movie and TV output-path and collision rules. Catalog correction
previews return proposed relative paths in `futureOutputs`. Shared Episode
metadata previews return base filenames in `outputNames`. Encoding can append a
source qualifier when a Media Item has multiple selections.
No metadata correction rewrites an existing job's provenance or a published
filename.

## HTTP and public JSON CLI

Paths and positionals below identify the same typed target. `C` denotes
`/api/disc-catalogs/<discRecordId>` and `A` denotes
`/api/archive-reviews/<archiveId>`. CLI examples omit the `rip-dvd` prefix.
Commands that preview structured inputs take one structured input source.
Writes also take `--key` and the applicable acknowledgement as structured
inputs. Responses carry the same information on both adapters.

| Operation | HTTP | JSON CLI | Main inputs and result |
| --- | --- | --- | --- |
| Find a Disc Catalog or archive | `GET /api/disc-catalogs`, `GET /api/archive-reviews` | `disc-catalog list`, `archive-review list` | State/view, optional query and cursor. Items, complete count, revision and previous/next cursors. |
| Disc Catalog and Season workspace | `GET C` | `disc-catalog show <discRecordId>` | Optional `seasonId` or `seasonNumber`, `collection`, `limit` and `cursor`. Return shared header and requested page of titles, roster or dispositions. |
| Disc Catalog history | `GET C/history` | `disc-catalog history <discRecordId>` | Optional `revisionId`, `legacySelectionId`, cursor and limit. Completed revisions, mappings and provenance. |
| Suggest mappings or reviewable roster | `GET C/suggestion` | `disc-catalog suggest <discRecordId>` | Optional `seasonId` or `seasonNumber` (TV only, mutually exclusive). Typed proposal and evidence, applicable roster/refreshed values, reasons and reviewed references. |
| Preview a draft change or completion where required | `POST C/preview` | `disc-catalog preview <discRecordId>` | Typed write body without key or acknowledgement. Exact plan and blockers. Requires no additional confirmation for ordinary one-click proposals. |
| Save or complete Movie/TV Cataloging | `POST C/movie`, `POST C/tv` | `disc-catalog save-movie <discRecordId>`, `disc-catalog save-tv <discRecordId>` | Typed write and expected revisions above, optional proposal reference, required preview token and acknowledgement for a consequential change. Return draft or completed revision and unresolved titles. |
| Open a correction draft | `POST C/reopen` | `disc-catalog reopen <discRecordId>` | Expected current completed revision and draft revision, key, optional reason. Return the draft and unchanged current completed revision. |
| Archive Review and history | `GET A`, `GET A/history`, `GET A/damage` | `archive-review show\|history\|damage <archiveId>` | Optional evidence collection, bound page cursor/limit, revision or history ID filter. Assessment paging uses the exact checkpoint and review-set identity. Return review and binding state separately from Cataloging. |
| Preview or commit an Archive Review change | `POST A/preview`, `POST A/decisions` | `archive-review preview\|commit <archiveId>` | Discriminated archive request below. Preview returns proposed effects, blockers and token. Commit returns committed identities and affected work. |
| Edit shared Media Item metadata | Existing Media Item search and reads; add `POST /api/media-items` for create and `POST /api/media-items/<mediaItemId>` for update or delete | Retain `media-item search\|show\|preview\|create\|update\|delete` | Shared local identity, expected item revision, type, parent, approved fields and reviewed affected references. Existing consequential preview and acknowledgement semantics. No archive argument or title mapping change. |
| Encode resolution, enqueue and requeue | Retain `GET/POST/PATCH /api/encode-jobs` and `GET /api/encode-readiness` | Retain `encode-queue`, `encode-resolve`, `encode-readiness`, `encode-enqueue`, `encode-requeue-preview`, `encode-requeue` | Add `bindingId` and `completedRevisionId` to fresh enqueue/requeue bodies, translated from `--binding-id` and `--completed-revision-id`. Keep reviewed `expectedSourceDecision` / `--source-decision` where applicable. Keep legacy selection/job IDs for correlation, never as proof. Version the changed input during staging. |

The typed Movie or TV write names `kind`, `intent`, `expected`, optional
`proposalRef`, and `edits`. An explicit edit is `map` with the typed role,
source and Media Item reference, `dismiss` with `layoutTitleId` and reason,
or `remove_disposition` with `layoutTitleId` and optional `mappingId`.
TV additionally names `season` and optional `rosterChanges`. Ordinary edits
are deltas keyed to source identity. Unmentioned titles and other Season passes
are preserved. A preview acknowledgement carries `previewToken` and
`acknowledge: true`. A proposal accepted for routine completion does not need
a second token. For example, after switching to an existing Season:

```json
{
  "kind": "tv_show",
  "intent": "complete",
  "expected": {
    "identificationRevision": "id-rev",
    "layoutRevision": "layout-rev",
    "draftRevision": "draft-after-season-one"
  },
  "season": { "seasonId": "season-two", "expectedRosterRevision": "roster-rev" },
  "edits": [{
    "action": "map",
    "role": "episode",
    "source": { "kind": "whole_title", "layoutTitleId": "layout-title-three" },
    "target": { "episodeId": "season-two-episode-one" }
  }],
  "mutationKey": "00000000-0000-4000-8000-000000000001"
}
```

Archive writes take `action`, `expected`, and the fields for that action.
`expected` contains the archived evidence and revision guards described above.
Commit adds `mutationKey` and applicable `previewToken`/`acknowledge`.
Reuse existing validation, reviewed-plan limits and result types for work
admission where applicable:

| Archive action | Additional request fields |
| --- | --- |
| `bind_playback` | `mappingId` and `playback` with `titleNumber`, `titleIdentityId` where applicable, optional inclusive `chapterStart`/`chapterEnd` and `effectiveAngle`. |
| `archive_only`, `reopen` | Source-scoped expected review and evidence identities; no mapping edit. |
| `accept_title_damage` | `operator`, exact-set review input, explicit exclusions and supported main-feature resolutions by binding and Title Identity. Commit uses existing acceptance acknowledgement fields with the exact preview. |
| `withdraw_title_damage` | `acceptedDecisionId` and `operator`, reviewed queue/claim impacts. |
| `confirm_legacy_review`, `queue_replacements` | Explicit legacy decision where applicable and `replacementEncodes` (selected predecessor job ID, eligible binding, profile, reviewed output path and optional priority). |
| `save_rearchive_plan` | `sourceArchiveId`, `expected.prior` and `expected.fresh` from Archive Review, and `bindings` with the `mappingId` and proved `playback` for each fresh mapping. Preview and commit on the fresh archive. |
| `accept_rearchive` | The same source and expected revisions, the saved `planRevision`, and `replacementEncodes` with predecessor job, fresh `bindingId`, Encoding Profile, output path and optional priority. Use an empty list to adopt without queuing replacements. Preview and acknowledge acceptance separately. |

For example, an operator can review evidence for a title that was renumbered in
the saved source and submit the reviewed binding with a key:

```json
{
  "action": "bind_playback",
  "expected": {
    "archiveReviewRevision": "review-rev",
    "sourceRevision": "source-rev",
    "completedRevisionId": "completed-catalog",
    "checkpoint": null
  },
  "mappingId": "original-title-mapping",
  "playback": { "titleNumber": 4, "effectiveAngle": 1 },
  "previewToken": "reviewed-binding-token",
  "acknowledge": true,
  "mutationKey": "00000000-0000-4000-8000-000000000002"
}
```

Use distinct reason codes for `STALE_CATALOG_REVISION`, `STALE_ARCHIVE_REVIEW`,
`CATALOGING_INCOMPLETE` and `PLAYBACK_BINDING_UNRESOLVED`. Retain existing
specific evidence, capacity, encode and Recovery reason codes and associated
details. A current but blocked workflow remains readable and shows why the
action is unavailable. Never turn a temporary read failure into an empty roster,
a missing historical record, or a reviewed decision.

## Migration and cutover handoff

Follow the additive [Disc Record model and migration plan](https://github.com/pmaidens/rip-dvd/issues/558#issuecomment-7241208714).
Stage the new projection while the existing interface is authoritative.
Reconcile equivalent legacy mappings only with proved source coordinates and
Media Item identity. Keep conflicts, incomparable fingerprints, unproved
main-feature selections and incomplete dispositions visible for review.
The same Episode number alone cannot justify linking legacy IDs. Preserve
original IDs and lineage, evidence, decisions, jobs and published outputs.
Every legacy selection is linked, unresolved with reason, or retained as
history. Legacy review completion alone supplies insufficient dispositions
to certify a new completed Disc Catalog. The current rules for legacy callers
and already submitted jobs continue during staging.

This table supplies the operation mapping for the
[cutover and rollback decision](https://github.com/pmaidens/rip-dvd/issues/561).
That ticket owns the final retirement inventory, activation order,
mixed-version write admission and rollback. The entries identify what each
replacement must cover.

| Existing HTTP route or action | Existing CLI | Replacement and request translation |
| --- | --- | --- |
| `GET /api/catalog-reviews/<archiveId>`; Catalog Review list projection in `GET /api/dashboard` and its events | `catalog-review list\|show`; `disc-selection show` | Separate Disc Catalog list/show/history and Archive Review list/show/history. Before following an old link, resolve the archive by ID and expose its Disc Record link or unresolved association. Translate archive-level offset collections into bound pages. History reads by legacy selection ID preserve original identities and correction/job links. Intake and archive details carry the new links. |
| `GET /api/catalog-reviews/<archiveId>/suggestion` | `catalog-review suggest` (`tmdb-id` and media type optional) | Disc Catalog suggestion takes the identified record and optional TV Season. A candidate for a different work goes through Disc Identification. |
| `POST /api/catalog-reviews/<archiveId>`, `create_mapping_proposal` or `create_episodic_mapping_proposal` | `catalog-review apply-proposal` | `save-movie` or `save-tv` with inspected layout references, expected draft/identification/layout revisions and typed edits. Translate `completeReview: true` to `intent: complete`. Movie/Episode targets use saved identities or reviewed creation inputs. Archive IDs and archive playback title numbers are invalid as Cataloging identifiers. |
| Same POST, `create_disc_selection`, `update_disc_selection`, `repair_disc_selection`, `correct_disc_selection`, `delete_disc_selection` | `disc-selection create\|preview\|update\|repair\|correct\|delete` | Content changes use a draft edit or removal and, where required, the change preview. A source-continuity repair uses Archive Review `bind_playback` preview/commit with a proved binding. Translate `discSelectionId` through history or migration links and use the relevant current revision. New writes never mutate the historical row. |
| Same POST, `create_media_item`, `update_media_item`, `delete_media_item` | `media-item create\|update\|delete` | Move web writes to Media Item routes. Keep shared search, preview and CLI verbs. Target the item and its revision rather than an archive. Season roster adoption and linked mapping use the TV transaction. |
| Same POST, `complete_review` with or without `replacementEncodes`; `archive_only`; `reopen` | `catalog-review preview-completion\|complete\|archive-only\|reopen` | Split completion into Disc Catalog completion and applicable Archive Review decision. Legacy source confirmation and explicit replacement plans use Archive Review preview/commit. Preserve distinct `archive_only` and Archive Review `reopen` with source checkpoint guards. A Cataloging correction uses `disc-catalog reopen`. |
| `GET /api/catalog-reviews/<archiveId>/damage`; POST subroutes `title-damage-acceptance-preview`, `title-damage-acceptance`, `title-damage-acceptance-withdrawal-preview`, `title-damage-acceptance-withdrawal` | `catalog-review damage\|preview-damage-acceptance\|accept-damage\|preview-withdrawal\|withdraw-damage` | Archive Review damage page and preview/commit. Carry original evidence/review-set scope, explicit exclusions, accepted-decision ID and exact preview inputs. |
| Catalog Review POST, `preview_rearchive_mapping_proposal`, `save_rearchive_mapping_proposal`, `accept_rearchive` | `catalog-review preview-rearchive-proposal\|save-rearchive-proposal\|preview-rearchive-acceptance\|accept-rearchive` | Archive Review preview/commit of the fresh plan and explicit acceptance. Carry source and fresh archive/revision identities, proposed or saved plan and replacement scope. |
| `/api/encode-jobs`, `/api/encode-readiness` and operational evidence/inspection | Existing queue, enqueue/requeue, readiness, cancel, evidence and inspection commands | Retain these interfaces. Version the additional fresh request guards at cutover. Preserve legacy job/result inspection and current evidence formats. |

Keep the preservation and Recovery command families, evidence and investigation
reads, Encoding Profiles, previews and output inspection routes. Require the
same guarded write behavior for accepted plans through HTTP and CLI. Historical
evidence and committed outcomes remain accessible after retiring the old
archive-centric command family.

## Module changes and verification

| Existing module or cluster | Planned treatment |
| --- | --- |
| `packages/application/src/catalog-review-command.ts`, `catalog-review-types.ts`, `catalog-review-read.ts`, `catalog-review-page.ts`, `catalog-review-workflow.ts` and archive-centric route/CLI handlers | Replace the combined interface with the two modules above. Reuse evidence serialization, Media Item projection, source validation and conditional workflow meanings where applicable. Keep the old adapters only for staging. |
| `packages/application/src/catalog-automation.ts`, `catalog-suggestion.ts`, `tmdb-catalog-adapter.ts` | Reuse normalized candidate, runtime, label and provider evidence where supported. Move identification choice to Disc Identification. Split typed Movie and TV placement, add reviewable roster snapshots and use exact local Episode identity rather than inferred contiguous numbering. |
| `packages/application/src/catalog-review-choice.ts`, `catalog-review-completion.ts`, `catalog-title-damage.ts`, `dvd-title-damage-acceptance*.ts`, `rearchive-acceptance.ts`, `corrected-encode-replacement.ts` | Keep the rules in Archive Review, replacing archive-centric mapping inputs with the relevant binding/revision. Preserve preview, acknowledgement, replay, historic decisions and existing per-format restrictions. |
| `packages/application/src/encoding-readiness.ts`, `encode-source-decision.ts`, `encode-jobs.ts`, `media-output-path.ts` and existing ownership/worker modules | Extend fresh-request resolution for completed revision and source binding. Keep claim identity, Recovery exclusion, format gates, output collision and publication rules. |
| `packages/data-access/src/internal/create-data-access.ts` and its SQLite schema | Add Disc Record catalog revisions, dispositions, local Episode invariants, provider-evidence references and archive-local bindings and history. Keep current rows and reconcile additively. Run mapping and roster writes atomically. |
| `apps/web/app/catalog/page.tsx` and `apps/web/components/catalog-review-*.tsx` | Replace the combined editor with the Disc Catalog and Archive Review destinations. Preserve the structured Movie workflow, usable manual source and Media Item choices, and separate detail/review controls. Use Option B for TV; keep provider, Release and archive status independent. |

The shared seam gives HTTP and CLI one place to apply revisions, derive
eligibility and explain stale decisions. Splitting by workflow keeps source
authority and output effects out of Movie/TV mapping callers. Movie and TV
mapping rules stay behind their respective typed writes. Keep SQLite and
archive-image ownership internal to the modules. Use synthetic provider data
and local source stand-ins in tests.

Exercise the application through the public JSON CLI with real persistence.
Add focused HTTP parity cases for guard, write, replay and structured errors,
and browser coverage for review, navigation and focus. Update the
[operator capability inventory](../agents/operator-capability-parity.md)
when the adapters land.

- **Cataloging:** unarchived, copying and archived discs; later-disc overlap and
  visible gaps; two Season passes with one final completion; roster adoption,
  existing local overrides, explicit placeholders, conflicted numbering,
  provider failure and stale edits; identity correction and durable editing
  after disc replacement; independent Release save.
- **Movie regression:** same supported featured-disc one-confirmation path,
  edition-appropriate explicit title or chapter mapping, Media Item reuse and
  extras, manual behavior with provider unavailable, previously valid output
  names and collision handling.
- **Source and history:** independently open Archive Review before Cataloging,
  prove a renumbered title path, reject an ambiguous binding, exercise
  checkpoint/ownership changes and stale exact-set previews during a write,
  withdrawal with queue/claim impact, preserved Recovery and format blocks,
  explicit Re-archive Acceptance, and historical outputs untouched.
- **Transactions and cutover:** batch rollback, latest revision and same-key
  replay after restart, compatible and conflicting legacy mappings, rejected
  fresh encode against a draft/unresolved source, and inspectable old job and
  review results after cutover.

The first release leaves TV chapter-based, combined and multi-source mapping
and multi-feature Movie automation to separate work. The source-selection
shape can evolve independently of the stable Media Item, revision and saved
archive binding. Published-file moves and automatic replacement remain out of
scope.
