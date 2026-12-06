# Qualify a Disc intake release

Pin the full candidate commit and record the identity of each web, worker,
maintenance and operator CLI image. Run the checks below for that candidate
before scheduling the switch. Keep deployment evidence, including the migration
plan and any captures of an actual installation, in private operator storage.

The numbers follow the [26-point acceptance checklist](https://github.com/pmaidens/rip-dvd/issues/547#issuecomment-7431622228).
Browser test names below refer to `apps/web/test/browser/`. CLI tests are in
`apps/operator-cli/src/`. Record any required manual result alongside the test
results. An unresolved item leaves the release unqualified.

| Check | Evidence to record |
| --- | --- |
| 1. Evidence index | Record the candidate commit and the result or private evidence location for each row of this table. |
| 2. Visual approval | Capture synthetic states and short interactions on the candidate. Record the operator's approval and resolution of objections. Use [the approved walkthrough](https://github.com/pmaidens/rip-dvd/issues/546#issuecomment-7264821790) as the reference. |
| 3. Carousel layout | Compare captures of Archiving, a saved source and an attention state to the reference. Check the drive header, neighbors, disc art or title, outer ring, readable metrics and visible actions. `disc-intake-candidate.e2e.ts` exercises selection and shared ring/status. |
| 4. Responsive access | Record desktop, tablet and phone evidence at 1440, 820 and 390 CSS pixels. Record browser and device. Use iOS Safari when available and record Chrome at iPhone 15 width as the fallback. Check enlarged text, keyboard focus and touch with `disc-intake-candidate.e2e.ts`, `disc-intake-actions.e2e.ts` and `optical-drive-order.e2e.ts`. |
| 5. Entry and durable routes | `disc-intake-candidate.e2e.ts`, `disc-inspection-investigation.e2e.ts`, `archive-investigation.e2e.ts`, `notifications.e2e.ts` and `disc-identification.e2e.ts` cover navigation, focus, durable detail destinations and saved archive handoff. Inspect the built routes and chunks for captured HTML, simulated event controls and the fixture-only Cataloging shell. |
| 6. Drives and shared order | `disc-intake-candidate.e2e.ts` covers missing, single and multiple drives, remembered selection, wrapping, swipe, focus and updates. `optical-drive-order.e2e.ts` covers the second client's selection across a save. Observe duplicate names and disabled and disconnected drives in the widths above. |
| 7. Status and progress | `disc-intake-candidate.e2e.ts` covers last-known observations, stale-cycle retirement and the transition to Source recovered. Compare the displayed lifecycle and ring to `disc-intake.test.ts` and the approved lifecycle matrix. Record any states reviewed manually, including zero, missing denominator and a warning at full recovery. |
| 8. Empty and Previous discs | `disc-intake-candidate.e2e.ts`, `disc-intake-previous.test.ts` and `disc-identification.e2e.ts` cover paging, reassociation, focus, counts and a cached-only Last outcome. |
| 9. Contextual actions | `disc-intake-actions.e2e.ts`, `archive-recovery-controls.e2e.ts`, `recovery-source-actions.e2e.ts` and `disc-inspection-investigation.e2e.ts` cover request, retry, cancellation, Stop and Resume, lost responses and source decisions. Record the action and its reviewed target at each required width. |
| 10. Investigation and focus | `archive-investigation.e2e.ts`, `disc-inspection-investigation.e2e.ts` and `disc-identification.e2e.ts` cover original attempt retention, disclosure, report copying, focus and draft dismissal. Review reduced motion and status without color. |
| 11. Identification | `disc-identification.e2e.ts` and `disc-identification-automatic.test.ts` cover concurrent Archiving, a provider outage, manual edits, Mark unidentified and saving to the original record after replacement. `fresh-encoding.test.ts` covers the authority of the binding and completed revision. |
| 12. Cataloging, Review and Release | `movie-disc-catalog.e2e.ts`, `tv-catalog-workspace.e2e.ts`, `disc-identification.e2e.ts`, `archive-review.e2e.ts` and `release-cataloging.e2e.ts` cover the durable workspaces, mapping corrections, saved-source handoff and independent Release writes. |
| 13. Artwork and attribution | `disc-identification.e2e.ts` and `artwork-upgrade.e2e.ts` cover scoped art, independent previews, fallback, language, Credits and continued intake. Record a readable fallback on the candidate. |
| 14. Observations, history and reports | `disc-intake.test.ts`, `disc-intake-previous.test.ts`, `disc-inspection-investigation.test.ts`, `archive-investigation.test.ts`, `archive-job-timing.test.ts` and `archive-job-duration-retention.test.ts`, plus `apps/web/app/api/disc-intake/route.test.ts` and browser reconnection coverage. |
| 15. Shared Archiving and Recovery guards | `disc-intake-actions.test.ts`, `archive-request-origin.test.ts`, `dvd-recovery-stop.test.ts`, `dvd-recovery-resume.test.ts` and `dvd-disc-verification.test.ts`, plus `apps/web/app/api/disc-intake/archiving-actions.test.ts` and the Recovery HTTP tests in the parity inventory. |
| 16. Settings | `optical-drive-order.test.ts` and `artwork-language.test.ts`, their HTTP route tests, `optical-drive-order.e2e.ts` and `disc-identification.e2e.ts`. |
| 17. Shared descriptive operations | `disc-identification.test.ts`, `disc-identification-automatic.test.ts`, `release.test.ts` and `artwork.test.ts`, with the matching identification, Releases and artwork route tests in the parity inventory. |
| 18. Shared Cataloging and source decisions | `disc-catalog-lifecycle.test.ts`, `archive-playback.test.ts`, `archive-review-rearchive.test.ts`, `archive-review-damage.test.ts` and `fresh-encoding.test.ts`, plus `apps/web/app/api/operator-command-parity.test.ts` and the Archive Review route tests. |
| 19. CLI and worker regressions | Run the public CLI and Archive Worker suites in `pnpm check`. Keep the checklist's named direct tests and `full-operator-parity.integration.test.ts` in the result. |
| 20. HTTP and browser regressions | Run `workflow-mutations.test.ts`, `operator-command-parity.test.ts`, dashboard and Recovery HTTP coverage with `pnpm check`. Run `pnpm test:browser` for the retained navigation, notification, job timing, Recovery and Encoding scenarios. Archive activity at `/discs/activity` retains the dashboard timing and Recovery views. |
| 21. ADR invariants | Review the [ADRs](../adr/) against `archive-worker.test.ts`, `dvd-disc-verifier.test.ts`, `archive-evidence.test.ts`, the Encode Worker suite and `tv-catalog-workspace.e2e.ts`. Record the synthetic rehearsal's checks for ownership, settlement and retained evidence. |
| 22. Repository and installed CLI gates | Record `pnpm check`, `pnpm test:browser`, `pnpm test:operator-cli-deployment` and `python3 -B -m unittest discover -s tests`. Confirm the [operator capability inventory](../agents/operator-capability-parity.md) names the canonical routes, the JSON CLI and their coverage. |
| 23. Migration accounting | Run `legacy-catalog-migration.test.ts` and the [offline rehearsal](offline-catalog-cutover-rehearsal.md). Compare dry-run and applied eligibility, dispositions, retained provenance and IDs, job inputs and publication digests. Keep the case with a conflicting TV mapping and the case with an incomparable fingerprint in the test run. |
| 24. Offline switch and recovery | Run `scripts/smoke-offline-cutover.mjs` with the pinned prior and candidate images. Record settlement, backup integrity, restore before replacement writes, matched readiness, repair forward and exact replay after loss of the response. |
| 25. Retirement | `catalog-cutover.test.ts` in the CLI and HTTP suites, `catalog-cutover.e2e.ts`, `fresh-encoding.test.ts` and the offline rehearsal cover retired calls, replacement reads, eligibility and retained outcomes. |
| 26. Artwork upgrade | `artwork-upgrade.e2e.ts` and `artwork.test.ts` verify an empty shared cache on upgrade, restart and outage, database-only restore, missing bytes, exact-digest restoration and intake independent of the provider. Verify the Compose data and Originals mounts and the permission and attribution policy in use. |

Follow the [offline procedure](offline-catalog-cutover-rehearsal.md) for the
production switch. Record the operator's explicit go/no-go after the offline
checks and before starting any write-capable replacement process. Before
reopening operator access, record the running image identities, readiness,
replacement routes and retained reads. Use the recovery decision in the
procedure if verification fails.
