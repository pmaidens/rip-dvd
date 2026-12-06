# Disc Preservation

This context describes how inserted discs are identified, preserved, and prepared for later media processing.

## Language

**Optical Drive**:
The physical device through which discs are observed and preserved.
_Avoid_: Reader, device

**Detected Disc**:
A fingerprinted disc observed in an Optical Drive.
_Avoid_: Disk, medium

**Disc Record**:
The description of an inspected disc layout that connects its identified content to its Original Disc Archives. It is distinct from an observation of the disc in an Optical Drive.
_Avoid_: Detected Disc, Original Disc Archive, Media Item

**Media Item**:
Named catalog content, such as a Movie, TV Show, Season, or Episode, that can be associated with content on multiple discs.
_Avoid_: Disc Record, Original Disc Archive, Release

**Catalog**:
The overall library of identified content and its relationships to discs.
_Avoid_: Disc Catalog, Original Disc Archive

**Disc Catalog**:
The identified contents of one Disc Record, including title-to-content mappings, content roles, named extras, and dismissals. It is the result of Cataloging and is independent of Archiving.
_Avoid_: Catalog, Archive Review

**Release**:
A grouping of Disc Records belonging to the same edition or package.
_Avoid_: Media Item, Disc Record, Season

**Disc Identification**:
The association of a Disc Record with the content or edition it represents, separate from assigning individual titles through Cataloging. It can identify a Movie or TV Show and may include Season, Release, disc number, and disc role when known.
_Avoid_: Disc Inspection, Cataloging, DVD Disc Verification, Operator Disc Confirmation

**Cataloging**:
The mapping of a Disc Record's individual titles to named Movies, Episodes, extras, or other content roles. Cataloging is independent of Archiving and may complete before or after it.
_Avoid_: Disc Identification, Archive Review, DVD Disc Verification

**Season Roster**:
The locally authoritative list of Episodes expected in a TV Show Season, including Episodes with no disc mappings yet.
_Avoid_: Owned episodes, disc episodes

**Episode**:
A Media Item in a TV Show Season with a stable identity independent of its number. It can appear on the Season Roster before any disc maps to it, and more than one Disc Record can map to it.
_Avoid_: DVD title, Encode Output

**Episode Number**:
The locally approved number of an Episode within its Season, used in output names with the Season number.
_Avoid_: DVD title number, position on disc, Episode identity

**Catalog Candidate**:
A DVD title judged likely to contain content worth Cataloging and requiring a Title Disposition before completion.
_Avoid_: Interesting title, main title

**Title Disposition**:
The recorded decision to map a Catalog Candidate to named content or dismiss it from Cataloging.
_Avoid_: Ignore flag, completion checkbox

**Archiving**:
Preservation of a Detected Disc as an Original Disc Archive, independently of Disc Identification and Cataloging.
_Avoid_: Cataloging, encoding, Archive Recovery

**Archive Review**:
Operator review of a saved Original Disc Archive's damage evidence and decisions affecting encoding eligibility. It is separate from mapping the disc's individual titles through Cataloging.
_Avoid_: Cataloging, Archive Recovery, encode request

**Archive Job**:
One started attempt to fulfill an Archive Request by preserving its Detected Disc as an Original Disc Archive. Saving that archive completes the Archive Job; subsequent Archive Recovery has a separate lifecycle.
_Avoid_: Rip job, copy job

**Archive Request**:
An operator's durable intent to preserve a Detected Disc. It may wait for the matching disc, may produce more than one Archive Job attempt, and owns any resumable DVD rescue state shared by those attempts.
_Avoid_: Queued Archive Job, approval

**Archive Recovery**:
Further attempts to recover unresolved source regions in a saved Original Disc Archive. Cataloging may proceed during Archive Recovery, but encoding requires a stable archive after recovery stops or completes.
_Avoid_: Re-archive, new Archive Request

**Archive Image Ownership**:
The operating-system lock held across a complete read or write interval for a
mutable Original Disc Archive image. Writer claims and worker leases are
diagnostic coordination evidence; they do not replace this ownership.
_Avoid_: Worker lease, recovery claim, database lock

**Recovery Stop**:
An operator's decision to stop Archive Recovery and keep the saved Original Disc Archive with its remaining damage evidence. Recovery stays stopped until explicitly resumed, and may resume only when no Encode Job is queued or running against that archive.
The decision also fences DVD Disc Verification for that Recovery attempt:
queued verification is invalidated, no further verification read is admitted,
and Stop remains `stopping` until verification work has settled and every
admitted verification or Recovery source command's exact device inode is
proven inactive. A source helper may acquire its descriptor before admission,
but it cannot read until that exact identity has committed durably. A later
drive-path reuse does not redirect the proof.
_Avoid_: Archive Request cancellation, archive deletion

**Recovery Resume**:
An operator's explicit, checkpoint-bound decision to start a new Archive
Recovery attempt after Recovery Stop, a no-progress pause, or a repaired
storage-fault pause. It reserves the archive against Encode work, waits
durably when no disc is inserted, and requires fresh insertion-scoped DVD Disc
Verification before source reads. Normal or low drive speed is requested for
that attempt, but firmware acceptance is recorded rather than assumed.
_Avoid_: Automatic retry, Archive Request retry, continuing an old attempt

**Archive-only Catalog Review**:
An operator's explicit choice to retain a saved Original Disc Archive without
accepting damage or allowing new encoding. The choice is recorded against the
current checkpoint after Archive Recovery stops or completes, persists if
Recovery runs again, and remains in history after the operator reopens Catalog
Review against later evidence.
_Avoid_: Recovery Stop, abandoned review, Title Damage Acceptance

**Operator Disc Confirmation**:
An operator's explicit assertion that the currently inserted disc is the source for one Archive Recovery attempt, recorded separately from automatic verification findings. It expires after a worker restart, reboot, disc removal, or detected source change.
_Avoid_: Verified fingerprint match, disc name match, permanent disc approval

**DVD Disc Verification**:
An automatic, insertion-scoped comparison of bounded raw-sector samples from a
currently inserted Detected Disc with immutable samples retained by an Original
Disc Archive. A match may contribute source authority for Archive Recovery only
while the insertion, archive checkpoint, and recovery storage prerequisites
remain current. It is neither Operator Disc Confirmation nor Filesystem
Verification, and it is not a whole-disc hash.
_Avoid_: Source verification, inserted-disc verification, disc confirmation

**Re-archive Mapping Proposal**:
An operator-reviewed draft that carries active Disc Selections from a prior Original Disc Archive to a fresh re-archive generation and validates them against the fresh Disc Inspection. It does not create Disc Selections or authorize encoding.
_Avoid_: Adopted mappings, replacement selections

**Fresh-source plan**:
An Archive Review record of the proposed fresh playback bindings and the reviewed Disc Catalog and source evidence for both Original Disc Archives. Saving the plan leaves each archive's scheduling policy in effect.

**Re-archive Acceptance**:
The explicit Archive Review decision that adopts the saved fresh-source plan, blocks new Encoding from the prior archive, and can queue the selected replacement Encode Jobs. The legacy Catalog Review workflow uses a Re-archive Mapping Proposal for the same decision.
_Avoid_: Catalog Review completion, proposal save

**Archive Integrity**:
The evidence-backed read completeness of an Original Disc Archive, distinct from structural validity and playback observations. Existing `unknown` records retain their lack of read-quality evidence, `clean_read` records a complete read without remaining unreadable sectors, `incomplete_read` is limited to `dvd-recovery-evidence-v1` archives with remaining Unrecovered Source sectors inside the accepted extent, and historical `watchable_salvage` records acceptance under the salvage policy used at the time; none guarantees an undamaged viewing experience or permission to encode.
_Avoid_: Bit-perfect, exact copy, Archive Job status

**Structural Assessment**:
An immutable set of versioned filesystem, DVD navigation, and title-enumeration findings for one committed Original Disc Archive checkpoint. It records each check's tested extent, outcome, reason, and evidence reference. It is separate from Archive Integrity, playback observations, and operator acceptance; a new checkpoint makes the prior assessment outdated.
_Avoid_: Archive Integrity, watchability verdict, damage acceptance

**Unrecovered Source**:
Source sectors not yet successfully preserved in an Original Disc Archive. Evidence distinguishes regions skipped without individual testing from sectors individually attempted unsuccessfully and retains their recovery history.
_Avoid_: Proven unreadable sectors, lost playback

**Title Damage Assessment**:
An assessment of a title's source damage, mapping coverage, and estimated affected playback for a particular saved archive revision and selected playback path and angle. Known damage and unknown impact can coexist; subsequent source changes make the assessment outdated.
_Avoid_: Watchability verdict, damage score

**Source-Continuity Risk**:
Source sectors recovered from a disc after the operator confirmed a mismatched or inconclusive DVD Disc Verification. The bytes are present, but their continuity with the saved source is uncertain. This remains visible after all sectors recover and Archive Integrity becomes `clean_read`.
_Avoid_: Unrecovered Source, corrupt sectors, accepted damage

**Title Identity**:
The evidence-backed continuity of a title across archive revisions. A matching title number alone does not establish continuity for catalog selections, assessments, or operator acceptance.
_Avoid_: Title number, title position

**Title Damage Acceptance**:
An operator's explicit acceptance of reported source damage or unknown impact for selected title content, tied to its archive revision, playback selection, and damage assessment. It is separate from catalog selection and from requesting an encode, and does not establish that an Encode Output is valid or watchable.
_Avoid_: Encode request, catalog selection, watchability approval

**Title Missing-Source Percentage**:
The proportion of a title's unique source sectors that remain unrecovered for its selected playback path and angle, including multiplexed content and navigation sectors. A complete percentage requires trustworthy complete mapping; shared sectors count independently for each affected title.
_Avoid_: Video damage percentage, playback lost percentage

**Estimated Affected Playback**:
The title timeline intervals associated with unrecovered source, qualified by timing method and mapping coverage. Repeated source appears at each playback occurrence; these intervals neither measure exact playback lost nor bound visible decoder effects.
_Avoid_: Seconds lost, exact damage duration

**Playback Observation**:
Evidence from an optional decode of a particular archive revision with recorded playback selection and decoder settings. Successful decoding does not establish watchability or replace source-damage evidence.
_Avoid_: Watchability guarantee, read completeness

**Damage Preview**:
An optional sample clip around an estimated affected playback interval, with surrounding context and the intended encoding settings, tied to a consistent archive revision. It illustrates sample decoding and is distinct from playback of the corresponding interval in a finished Encode Output.
_Avoid_: Final-output proof, exact damage prediction

**Browser Viewing Rendition**:
An authenticated, browser-compatible derivative of a Damage Preview or Encode Output for in-app playback. Its stream conversions and omitted or burned subtitles are recorded; it does not replace the canonical media.
_Avoid_: Original preview, exact output

**Skipped Region**:
A range left unresolved during the initial archive copy after a read request fails. Its sectors have not necessarily been tested individually and must not all be called unreadable.
_Avoid_: Bad sectors, proven damage

**Individually Failed Sector**:
A sector that failed a read attempted on that sector alone. This records the observed failure, not a claim that a later attempt cannot recover it.
_Avoid_: Permanently unreadable sector

**Archive Boundary Evidence**:
The versioned provenance that identifies the Disc Inspection size accepted as an Original Disc Archive's complete publication boundary. Historical archives may have no Archive Boundary Evidence.
_Avoid_: Boundary metadata, archive size note

**Archive Audit**:
A bounded, read-only evaluation of Original Disc Archives that retains progress, findings, completeness, and separately whether record selection was truncated. It does not modify archives or perform remediation.
_Avoid_: Filesystem Verification, repair scan

**Archive Audit Run**:
One durable attempt to perform an Archive Audit with explicit record, concurrency, file-time, and runtime bounds.
_Avoid_: Audit Job, verification run

**Filesystem Verification**:
A read-only check of one persisted artifact's recorded path, accessibility, and size. It is narrower than an Archive Audit and does not modify or repair the artifact.
_Avoid_: Archive Audit, repair

**Disc Inspection**:
An insertion-scoped examination that establishes a disc's identity and describes its contents before preservation begins.
_Avoid_: Hash Job, rip, metadata scan, drive inspection

**Retained Encode Output**:
A prior final preserved when a corrected Encode Job publishes a replacement. Its durable provenance links the predecessor and replacement Encode Jobs and marks it eligible for future operator-directed cleanup.
_Avoid_: Backup, failed output

**Worker Incident**:
A durable, operator-facing record of a worker polling or recovery failure that does not belong to a Disc Inspection, Archive Job, or Encode Job. Repeated matching failures coalesce while active, and a later successful pass records recovery without erasing recent history.
_Avoid_: Alert, error event, worker log
