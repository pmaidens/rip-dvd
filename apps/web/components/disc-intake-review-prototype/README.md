# Disc intake operator review

Throwaway, synthetic prototype for [Validate the complete Disc intake carousel
across screen sizes](https://github.com/pmaidens/rip-dvd/issues/546). Prepared for
direct operator review and accepted as the carousel interaction reference.
The acceptance covers this synthetic study and its handoffs, not a production
implementation or a replacement Cataloging editor.

Open `index.html` in a browser. No installation, server, credentials, database or
application worker is needed. All controls change browser memory. Reload resets
the samples. The file's Content Security Policy prevents network requests.

Use Phone, Tablet and Desktop to change the product width. Also review with the
browser itself at those sizes, particularly dialogs and browser Back. Open
**Guided reviews and simulated events** for ten walkthroughs, the full lifecycle
selector, arbitrary events and readable current state. A dialog has its own
**Simulate an event in this dialog** controls for replacement, background matches,
worker transitions, changed evidence, preview failures and lost responses.

Tab reaches the named controls. Arrow keys select drives only within the drive
selector or carousel. Escape and Back dismiss a clean dialog and ask before
discarding edits. The prototype has no automatic carousel movement or animated
progress, including under reduced motion.

The product preserves the selected [Carousel reference with the Focus status
header](https://github.com/pmaidens/rip-dvd/tree/4ea8a8b5/apps/web/components/disc-intake-prototype).
Its palette, neighboring discs, circular artwork with centre hole, progress ring
and contextual toolbar are derived from that immutable source. Artwork and names
are synthetic. The Credits view demonstrates attribution placement without
downloading provider images or branding.

The scenario model follows these approved decisions:

- [Decide drive status and progress semantics](https://github.com/pmaidens/rip-dvd/issues/539#issuecomment-6621759646)
- [Decide drive identity, selection and absent-disc work visibility](https://github.com/pmaidens/rip-dvd/issues/540#issuecomment-7235088359)
- [Decide movie and TV artwork matching and correction](https://github.com/pmaidens/rip-dvd/issues/541#issuecomment-7234875762)
- [Decide Disc Record relationships and title mapping migration](https://github.com/pmaidens/rip-dvd/issues/558#issuecomment-7241208714)
- [Decide the Disc Identification flow](https://github.com/pmaidens/rip-dvd/issues/559#issuecomment-7247262438), with durable editing after removal revised by [Decide Release management interaction](https://github.com/pmaidens/rip-dvd/issues/560#issuecomment-7258380038)
- [Decide contextual actions and detail workflows](https://github.com/pmaidens/rip-dvd/issues/544#issuecomment-7259028770)
- [Decide artwork delivery, caching and fallback behavior](https://github.com/pmaidens/rip-dvd/issues/543#issuecomment-7260026283)
- [Specify shared Disc intake contracts and capability parity](https://github.com/pmaidens/rip-dvd/issues/545#issuecomment-7260939620)

Cataloging and Archive Review destinations demonstrate durable targeting, draft
preservation, Release interactions and eligibility distinctions. Detailed title
mapping, damage-review and encoding workflows remain owned by their separate
specifications. Cache, restart, provider and worker observations are simulated;
this artifact supplies no persistence or production parity evidence.

The Cataloging destination is explicitly a handoff preview. It does not propose
a mapping editor. The existing Movie mapping workflow must be preserved. The
separate [Validate the Option B TV cataloging workspace](https://github.com/pmaidens/rip-dvd/issues/296)
ticket owns the structured TV Season Roster and title-to-Episode interaction.
Draft preservation is exercised through a collapsed, labelled review fixture,
not a free-form mapping field.

The validation ticket holds the agreed resolution and immutable artifact links.
Keep this captured HTML shell on its throwaway branch, outside production.

## Accepted review

- The initial desktop Archiving view was reviewed directly. The operator
  confirmed that the drive status, progress meaning and available actions are
  clear.
- The phone-width failure view was reviewed directly. The operator said the
  mobile view is fine.
- The operator rejected the apparent free-form mapping editor. That field was
  only a draft-preservation placeholder, but its presentation implied an actual
  Cataloging proposal. It has been removed and replaced with explicitly labelled
  review controls. The Movie and TV Cataloging workflows have not been accepted
  through this carousel review.
- The operator confirmed the tablet replacement case clearly identifies the
  original Disc Record as the save target while the drive contains another disc.
- The operator confirmed checking the remaining scenarios, including tablet and
  keyboard behavior, replacement while editing, Recovery Stop/Resume and pending
  confirmations, reports across retries, artwork and reconnect fallbacks.
- No remaining objection to the carousel direction was raised. The Cataloging
  clarification above remains part of the accepted boundary.

Agent browser inspection covered 390, 820 and 1440 pixel widths without horizontal
overflow, keyboard containment and dirty dismissal, original-record saving after
replacement, cancellation overtaken by saving, exact lost-response replay,
explicit Resume speed, Release draft preservation and artwork fallback. Inline
scripts parse and the exercised browser flows reported no runtime errors.
These checks provide prototype evidence; production behavior still requires the
shared application, JSON CLI, HTTP and browser coverage specified by the contracts.
