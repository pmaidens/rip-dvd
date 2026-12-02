# Option B review prototype

Try the structured TV Cataloging workflow for a later disc and a disc that spans
Seasons. The prototype uses fictional fixtures and holds edits in browser memory.
Reload or choose **Reset example** to start over.

Open `index.html` directly, or serve this directory from the repository root:

```sh
python3 -m http.server 3001 --bind 127.0.0.1 --directory apps/web/app/catalog/episodic-prototype/option-b
```

- [Later disc with a gap](http://127.0.0.1:3001/?scenario=late-disc). Check the
  Episode already on Disc 4 and the two missing Episodes. Confirm the proposed
  mappings while Archiving is still running.
- [Disc spanning two Seasons](http://127.0.0.1:3001/?scenario=two-seasons).
  Accept the Season 1 suggestions, choose **Save & map another Season**, and
  finish the last title in Season 2. Earlier mappings stay in the same draft.

The scenario picker also covers corrected identification, new Shows and Seasons,
uncertain mappings, unavailable metadata and the structured Movie handoff.
**Walkthrough & simulated events** lets you change the archive state or inject a
save failure. Edit dialogs can simulate replacing or removing the disc mid-edit.

A disposable Playwright check uses the repository's installed Chromium and
writes screenshots to `docs/prototypes/episodic-catalog/`:

```sh
node apps/web/test/browser/.tmp-option-b-review.mjs
```

The [Option B validation ticket](https://github.com/pmaidens/rip-dvd/issues/296)
holds the review scope.
