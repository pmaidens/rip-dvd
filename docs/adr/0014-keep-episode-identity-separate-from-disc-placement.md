# Keep Episode identity separate from disc placement

A Season Roster contains durable Episode Media Items, including expected Episodes that
have no mapped title yet. The Disc Catalog owns title mappings. This keeps gaps
in Season coverage visible and lets the same Episode appear on more than one
disc or change its approved name or number without losing its identity.

## Episode identity and numbering

- A Season belongs to one TV Show. An Episode belongs to one Season and has a
  stable local identity. Approved Season numbers are unique within a Show, and
  approved Episode numbers are unique within a Season. A number is a position
  within that hierarchy.
- For a new Season, propose names and numbers from TMDB's standard Season roster.
  The operator can accept the roster in one action. TMDB is the only automatic
  numbering source for the first release. Existing approved local numbers and
  manual overrides take precedence. Output names use the approved local Season
  and Episode numbers.
- Keep provider identities, locale, order, and snapshot provenance separate from
  approved local values. TMDB DVD Episode Groups, when applicable to a disc,
  inform title placement. Provider refreshes propose changes for review. Preserve
  approved values when the provider is unavailable or returns an incomplete roster.
- If the Episode and its number are verified but its name is unknown, the
  operator can explicitly accept a numbered placeholder and its missing-name
  flag. Keep uncertainty about the Episode itself in the mapping draft.

## Cataloging and corrections

- Start with the TV Show and any known Season from Disc Identification. Each
  initial Episode mapping links one whole DVD title to one Episode. Several Disc
  Records can map to the same Episode, each as a separate source. Keep title
  selection and mapping separate from Episode identity so later workflows can use
  chapter ranges or express combined Episodes and Episodes assembled from several
  sources.
- Work on one Season at a time. If a disc spans Seasons of the same Show, save
  each pass into the same Disc Catalog draft, retain earlier mappings and
  continue with the unresolved titles. Record a mapped or dismissed disposition
  for every Catalog Candidate before completing the revision. Automatic
  dismissals must remain visible and reversible.
- Editing Episode details updates the shared Media Item. Changing the Episode
  mapped to a DVD title changes that title's mapping on the Disc Record. On a
  Show or Season correction, keep earlier mappings visible for review. Carry a
  mapping forward only when its Episode identity still fits the corrected
  context. Equal Episode numbers across Seasons are insufficient evidence.
- A correction draft leaves the current completed Disc Catalog revision in
  effect. Fresh requests using a newly completed revision require compatible
  playback bindings and eligible evidence for the particular saved archive.
  Preserve existing Encode Job inputs and published outputs. File moves and
  replacements require separate, explicit work.

## Existing catalog

Migrate additively under the [Disc Record model and migration decision](https://github.com/pmaidens/rip-dvd/issues/558#issuecomment-7241208714).
Reuse an identity where a shared provider ID or other clear evidence proves the
match and approved local values are compatible. Keep conflicting numbering,
ambiguous identities and malformed TV hierarchies visible for review, with the
original records and their mapping and encoding history retained. The same
Season or Episode number alone cannot justify merging records. Preserve Movie
hierarchies and valid Disc Selections under the existing migration rules.

See [Decide the TV catalog domain model and invariants](https://github.com/pmaidens/rip-dvd/issues/298)
and the [TV metadata research](https://github.com/pmaidens/rip-dvd/issues/297#issuecomment-5504404868).
