"use client";

import type { DiscIntakeDrive, DiscIntakeOverview } from "@rip-dvd/application";
import Link from "next/link";
import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent } from "react";

import { watchDiscIntake, type ObservationStatus } from "../lib/disc-intake-observation";
import { archiveDetailHref, inspectionHref, inspectionReturnFocus } from "../lib/disc-inspection-navigation";
import { formatDuration } from "../lib/display-value";
import { ArchiveJobTimingDisplay } from "./archive-job-timing";
import styles from "./disc-intake-candidate.module.css";

const selectionKey = "rip-dvd.disc-intake.drive";
const focusKey = "discIntakeFocus";

function rememberedDrive() {
  try { return sessionStorage.getItem(selectionKey) ?? localStorage.getItem(selectionKey); }
  catch { return null; }
}

function rememberDrive(id: string) {
  try {
    sessionStorage.setItem(selectionKey, id);
    localStorage.setItem(selectionKey, id);
  }
  catch { /* URL selection also works when browser storage is unavailable. */ }
}

function DiscFace({ drive }: { drive: DiscIntakeDrive }) {
  const { insertion } = drive;
  const { metric, ring, status } = drive.presentation;
  return (
    <span className={styles.disc} aria-hidden="true" data-tone={status.tone} data-ring={ring}
      data-inserted={insertion.state === "inserted"}
      style={{ "--progress": `${metric?.percent ?? 0}%` } as CSSProperties}>
      <span className={styles.discSurface}>
        {insertion.state === "inserted" && insertion.label && <span className={styles.discTitle}>{insertion.label}</span>}
        <span className={styles.discHub} />
      </span>
    </span>
  );
}

const unavailableLabels = {
  archive_request: "Archive Request unavailable",
  original_disc_archive: "Saved archive association unavailable",
  archive_recovery: "Archive Recovery unavailable",
  checkpoint: "Archive checkpoint unavailable",
};

function DriveObservation({ drive, lastKnown }: { drive: DiscIntakeDrive; lastKnown: boolean }) {
  const { insertion } = drive;
  const { status, metric, ring, attention } = drive.presentation;
  const secondaryAttention = new Map(attention.filter(({ code }) => code !== status.code)
    .map(({ code, label }) => [code, label]));
  const attentionDetails = secondaryAttention.size > 0 ? (
    <ul className={styles.attentionDetails}>
      {[...secondaryAttention].map(([code, label]) => <li key={code}>{label}</li>)}
    </ul>
  ) : null;
  const job = insertion.state === "inserted" ? insertion.archiveJob : null;
  const archive = insertion.state === "inserted" ? insertion.originalDiscArchive : null;
  const initialJob = archive?.initialJob ?? null;
  const timingJob = job && (job.status !== "completed" || !archive) ? job : initialJob;
  const rate = insertion.state === "inserted" ? insertion.inspection.rateBytesPerSecond : null;
  const metricText = metric?.percent == null ? null : metric.kind === "archiving"
    ? `${metric.percent}% of copy processed` : `Source recovered ${metric.percent === 100 ? "100" : metric.percent.toFixed(1)}%`;
  const eta = insertion.state === "inserted" ? job?.progress?.etaSeconds ?? insertion.inspection.etaSeconds : null;
  return (
    <div className={styles.observation}>
      <p className={styles.primaryStatus} data-tone={status.tone}>
        <span className={styles.statusText} id="disc-intake-selected-status" role="status">
          <span className={styles.dot} aria-hidden="true" />
          {lastKnown && <span className="visually-hidden">Last known. </span>}
          {status.label}
        </span>
        {metricText && <span className={styles.percent}>{metricText}</span>}
      </p>
      {insertion.state === "inserted" && <h3>{insertion.label ?? "Unidentified disc"}</h3>}
      <dl className={styles.driveFacts}>
        <div><dt>Configuration</dt><dd>{drive.configuration.enabled ? "Enabled" : "Disabled"}</dd></div>
        <div><dt>Connection</dt><dd>{drive.connection.state === "connected" ? "Connected" : "Disconnected"}</dd></div>
        <div><dt>Insertion</dt><dd>{insertion.state === "inserted" ? "Disc inserted" : insertion.state === "empty" ? "No disc inserted" : "Unknown"}</dd></div>
      </dl>
      {ring !== "unfilled" && (
        <span className="visually-hidden" role="progressbar"
          aria-label={lastKnown ? "Last known " + (metric?.label ?? status.label) : metric?.label ?? status.label}
          aria-describedby="disc-intake-selected-status"
          aria-valuenow={metric?.percent ?? undefined} aria-valuetext={metricText ?? undefined} />
      )}
      {metric?.percent === null && <p className={styles.savedArchive}>
        {metric.kind === "source_recovered" ? "Read completeness unavailable" : "Copy progress unavailable"}
      </p>}
      {archive && status.code !== "archive_saved" && status.code !== "recovery_queued" &&
        <p className={styles.savedArchive}>Original Disc Archive saved</p>}
      {insertion.state === "inserted" && archive && (
        <details className={styles.archiveDetails}>
          <summary>Saved archive details</summary>
          <dl className={styles.driveFacts}>
            <div><dt>Archive Integrity</dt><dd>{archive.integrity.replaceAll("_", " ")}</dd></div>
            <div><dt>Source-Continuity Risk</dt><dd>{archive.sourceContinuityRisk === null ? "Unavailable" :
              archive.sourceContinuityRisk ? "Recorded" : "No recorded risk"}</dd></div>
            <div><dt>Encoding eligibility</dt><dd>{archive.encodingEligibility.state === "selection_specific" ?
              "Check the Disc Selection" : archive.encodingEligibility.state}</dd></div>
            {insertion.archiveRecovery && <div><dt>Archive Recovery</dt><dd>{insertion.archiveRecovery.status.replaceAll("_", " ")}</dd></div>}
            {insertion.archiveRecovery?.faultCode && <div><dt>Recovery fault</dt>
              <dd>{insertion.archiveRecovery.faultCode.toLowerCase().replaceAll("_", " ")}</dd></div>}
            {metric?.kind === "source_recovered" && metric.percent !== null &&
              <div><dt>Source sectors unresolved</dt><dd>{metric.unresolvedSectorCount} of {metric.acceptedExtentSectorCount}</dd></div>}
            {insertion.archiveRecovery?.passAttempted && <div><dt>Pass attempted</dt><dd>{insertion.archiveRecovery.passAttempted.percent}%</dd></div>}
          </dl>
          {attentionDetails}
        </details>
      )}
      {!archive && attentionDetails}
      {insertion.state === "inserted" && insertion.unavailable.filter((kind) => unavailableLabels[kind] !== status.label).map((kind) => (
        <p className={styles.savedArchive} key={kind}>{unavailableLabels[kind]}</p>
      ))}
      {(timingJob || (!lastKnown && (rate !== null || eta !== null))) && (
        <div className={styles.measurements}>
          {timingJob && <ArchiveJobTimingDisplay key={`${timingJob.id}:${timingJob.timing.observedAt}`} timing={timingJob.timing} provisional={lastKnown} />}
          {!lastKnown && rate !== null && <p>Read rate {new Intl.NumberFormat().format(rate)} B/s</p>}
          {!lastKnown && eta !== null && <p>Estimated time remaining {formatDuration(eta)}</p>}
        </div>
      )}
    </div>
  );
}

export function DiscIntakeCandidate() {
  const [overview, setOverview] = useState<DiscIntakeOverview | null>(null);
  const [counts, setCounts] = useState<DiscIntakeOverview["counts"]>(null);
  const [observationStatus, setObservationStatus] = useState<ObservationStatus>("connecting");
  const [selection, setSelection] = useState<{ explicit: string | null; remembered: string | null } | null>(null);
  const watcher = useRef<ReturnType<typeof watchDiscIntake> | null>(null);
  const main = useRef<HTMLElement>(null);
  const intakeHeading = useRef<HTMLHeadingElement>(null);
  const selectedHeading = useRef<HTMLHeadingElement>(null);
  const driveStrip = useRef<HTMLDivElement>(null);
  const focusToRestore = useRef<string | null>(null);
  const touchStart = useRef<{ id: number; x: number; y: number } | null>(null);

  useEffect(() => {
    const readLocation = () => {
      const url = new URL(window.location.href);
      const returnFocus = url.searchParams.get("focus");
      setSelection({ explicit: url.searchParams.get("drive"), remembered: rememberedDrive() });
      focusToRestore.current = returnFocus ?? window.history.state?.[focusKey] ?? null;
      if (returnFocus) {
        url.searchParams.delete("focus");
        window.history.replaceState({ ...window.history.state, [focusKey]: returnFocus }, "", url);
      }
    };
    readLocation();
    const cancelFocusRestore = () => { focusToRestore.current = null; };
    const restoreCachedLocation = (event: PageTransitionEvent) => {
      if (event.persisted) readLocation();
    };
    window.addEventListener("popstate", readLocation);
    window.addEventListener("pageshow", restoreCachedLocation);
    window.addEventListener("pointerdown", cancelFocusRestore, true);
    window.addEventListener("keydown", cancelFocusRestore, true);
    watcher.current = watchDiscIntake({
      onOverview(snapshot) {
        const focused = document.activeElement;
        if (focused instanceof HTMLElement && driveStrip.current?.contains(focused)) {
          focusToRestore.current ??= focused.dataset.intakeFocus ?? null;
        }
        setOverview(snapshot);
        if (snapshot.counts) setCounts(snapshot.counts);
      },
      onStatus: setObservationStatus,
    });
    return () => {
      watcher.current?.dispose();
      window.removeEventListener("popstate", readLocation);
      window.removeEventListener("pageshow", restoreCachedLocation);
      window.removeEventListener("pointerdown", cancelFocusRestore, true);
      window.removeEventListener("keydown", cancelFocusRestore, true);
    };
  }, []);

  const drives = overview?.drives ?? [];
  const selected = selection?.explicit !== null && selection?.explicit !== undefined
    ? drives.find((drive) => drive.id === selection.explicit)
    : drives.find((drive) => drive.id === selection?.remembered) ??
      drives.find((drive) => drive.configuration.enabled) ?? drives[0];
  const selectedId = selected?.id;
  const selectedIndex = selected ? drives.indexOf(selected) : -1;
  const lastKnown = overview !== null && observationStatus !== "current";
  const multiple = drives.length > 1;

  function selectDrive(id: string) {
    const url = new URL(window.location.href);
    if (url.searchParams.get("drive") !== id) {
      url.searchParams.set("drive", id);
      window.history.replaceState(window.history.state, "", url);
    }
    rememberDrive(id);
    setSelection({ explicit: id, remembered: id });
  }

  useEffect(() => {
    if (selection === null || !selectedId) return;
    if (selection.explicit === null) selectDrive(selectedId);
    else rememberDrive(selectedId);
  }, [selection, selectedId]);

  useEffect(() => {
    if (!overview || !selection || !focusToRestore.current) return;
    const key = focusToRestore.current;
    const recordReturn = key.startsWith("inspection:") || key.startsWith("archive:");
    if (recordReturn && lastKnown) return;
    focusToRestore.current = null;
    const control = Array.from(main.current?.querySelectorAll<HTMLElement>("[data-intake-focus]") ?? [])
      .find((element) => element.dataset.intakeFocus === key);
    if (recordReturn) {
      (control ?? selectedHeading.current ?? intakeHeading.current)?.focus();
    } else if (!document.activeElement || document.activeElement === document.body) {
      control?.focus({ preventScroll: true });
    }
  }, [overview, selection, lastKnown]);

  const driveOrderRevision = overview?.driveOrderRevision;
  useEffect(() => {
    const strip = driveStrip.current;
    if (!strip) return;
    const focused = document.activeElement;
    const chip = focused instanceof HTMLButtonElement && strip.contains(focused)
      ? focused : selectedId ? document.getElementById(`intake-drive-${selectedId}`) : null;
    if (!chip) return;
    const railBounds = strip.getBoundingClientRect();
    const chipBounds = chip.getBoundingClientRect();
    const padding = 5;
    if (chipBounds.left < railBounds.left + padding) {
      strip.scrollLeft += chipBounds.left - railBounds.left - padding;
    } else if (chipBounds.right > railBounds.right - padding) {
      strip.scrollLeft += chipBounds.right - railBounds.right + padding;
    }
  }, [selectedId, selectedIndex, driveOrderRevision]);

  function adjacent(id: string, shift: number) {
    const index = drives.findIndex((drive) => drive.id === id);
    return drives[(index + shift + drives.length) % drives.length]!;
  }

  function handleArrow(event: KeyboardEvent<HTMLElement>) {
    if (!multiple || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    const focusedChip = (event.target as HTMLElement).closest<HTMLButtonElement>("button[data-drive-id]");
    const from = focusedChip?.dataset.driveId ?? selectedId;
    if (!from) return;
    event.preventDefault();
    const target = adjacent(from, event.key === "ArrowLeft" ? -1 : 1);
    selectDrive(target.id);
    if (focusedChip) document.getElementById(`intake-drive-${target.id}`)?.focus();
  }

  function startSwipe(event: PointerEvent<HTMLDivElement>) {
    if (!multiple || event.pointerType !== "touch" || !event.isPrimary) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    touchStart.current = { id: event.pointerId, x: event.clientX, y: event.clientY };
  }

  function finishSwipe(event: PointerEvent<HTMLDivElement>) {
    const start = touchStart.current;
    if (start?.id !== event.pointerId) return;
    touchStart.current = null;
    const horizontal = event.clientX - start.x;
    const vertical = event.clientY - start.y;
    if (multiple && selectedId && Math.abs(horizontal) >= 45 && Math.abs(horizontal) > Math.abs(vertical) * 1.5) {
      selectDrive(adjacent(selectedId, horizontal < 0 ? 1 : -1).id);
    }
  }

  const inspection = selected?.insertion.state === "empty" ? null : selected?.insertion.inspection;
  const reportAttemptId = inspection?.reportAttemptId;
  function rememberFocus(key: string) {
    window.history.replaceState({ ...window.history.state, [focusKey]: key }, "");
  }

  const insertion = selected?.insertion.state === "inserted" ? selected.insertion : null;
  const request = insertion?.archiveRequest;
  const archive = insertion?.originalDiscArchive;
  const failedJob = insertion?.archiveJob?.status === "failed" ? insertion.archiveJob : null;

  const previous = multiple && selected ? adjacent(selected.id, -1) : null;
  const next = multiple && selected ? adjacent(selected.id, 1) : null;
  const unavailableTarget = overview && selection?.explicit != null && !selected;

  return (
    <main ref={main} className={styles.intake} onFocus={(event) => {
      const key = (event.target as HTMLElement).dataset.intakeFocus;
      if (!key) return;
      window.history.replaceState({ ...window.history.state, [focusKey]: key }, "");
    }}>
      <header className={styles.header}>
        <div>
          <h1 ref={intakeHeading} tabIndex={-1}>Disc intake candidate</h1>
          <Link href="/discs">Open Disc intake actions</Link>
        </div>
        <div className={styles.tools}>
          <p id="disc-intake-observation-status" role="status" aria-atomic="true">
            {lastKnown && <strong>Last known. </strong>}
            {observationStatus === "current" ? "Current observations" : observationStatus === "unavailable"
              ? "Connection unavailable" : "Waiting for observations"}
          </p>
          <button type="button" data-intake-focus="refresh" onClick={() => watcher.current?.refresh()}>
            {observationStatus === "unavailable" ? "Retry connection" : "Refresh"}
          </button>
        </div>
      </header>

      {overview && <p className={styles.counts} role="status" aria-label="Disc intake totals" aria-atomic="true">
        {counts ? <>
          {(lastKnown || overview.counts === null) && <strong>Last known. </strong>}
          {counts.active} active · {counts.saved} saved · {counts.needAttention} need attention
        </> : "Totals unavailable"}
      </p>}

      {drives.length > 0 && (
        <div ref={driveStrip} className={styles.driveStrip} role="group" aria-label="Choose an Optical Drive"
          aria-describedby="disc-intake-observation-status" onKeyDown={handleArrow}>
          {drives.map((drive) => {
            const { status } = drive.presentation;
            return (
              <button id={`intake-drive-${drive.id}`} data-drive-id={drive.id} data-intake-focus={`drive-${drive.id}`}
                className={styles.driveChip} key={drive.id} type="button" onClick={() => selectDrive(drive.id)}
                aria-pressed={selectedId === drive.id} data-tone={status.tone}>
                <span className={styles.dot} aria-hidden="true" />
                <span><strong>{drive.name}</strong><span className={styles.chipStatus}>{status.label}</span></span>
              </button>
            );
          })}
        </div>
      )}

      {unavailableTarget ? (
        <p className={styles.message} role="status">
          {lastKnown ? "The selected Optical Drive has no retained observation." : "The selected Optical Drive is unavailable."}
          {drives.length > 0 && " Choose a registered drive above."}
        </p>
      ) : overview && drives.length === 0 ? <p className={styles.message}>No Optical Drives registered.</p> : null}

      {selected && (
        <section className={styles.carousel} aria-roledescription="carousel" aria-label="Optical Drives"
          data-last-known={lastKnown} tabIndex={0} data-intake-focus="carousel" onKeyDown={handleArrow}>
          <div className={styles.selectedDrive}>
            <h2 ref={selectedHeading} tabIndex={-1}>{selected.name}</h2>
            {selected.hardwareName && <p>{selected.hardwareName}</p>}
          </div>
          <div className={styles.scene}>
            {previous && <button type="button" className={styles.arrow} data-intake-focus="previous"
              aria-label="Previous Optical Drive" onClick={() => selectDrive(previous.id)}>‹</button>}
            {previous && previous.id !== next?.id && (
              <button type="button" className={styles.neighbor} data-intake-focus="left-neighbor"
                aria-label={`Show ${previous.name}`} onClick={() => selectDrive(previous.id)}><DiscFace drive={previous} /></button>
            )}
            <div className={styles.swipeArea} onPointerDown={startSwipe} onPointerUp={finishSwipe}
              onPointerCancel={() => { touchStart.current = null; }}>
              <DiscFace drive={selected} />
            </div>
            {next && <button type="button" className={styles.neighbor} data-intake-focus="right-neighbor"
              aria-label={`Show ${next.name}`} onClick={() => selectDrive(next.id)}><DiscFace drive={next} /></button>}
            {next && <button type="button" className={styles.arrow} data-intake-focus="next"
              aria-label="Next Optical Drive" onClick={() => selectDrive(next.id)}>›</button>}
          </div>
          <DriveObservation drive={selected} lastKnown={lastKnown} />
          {inspection && (
            <div className={styles.inspectionLinks}>
              <Link href={inspectionHref(inspection.id, { driveId: selected.id })}
                onNavigate={() => rememberFocus(inspectionReturnFocus(inspection.id))}
                data-intake-focus={inspectionReturnFocus(inspection.id)}>View details</Link>
              {reportAttemptId && (
                <Link href={inspectionHref(inspection.id, {
                  driveId: selected.id, attemptId: reportAttemptId, triggeringAttemptId: reportAttemptId,
                })}
                  onNavigate={() => rememberFocus(inspectionReturnFocus(inspection.id, reportAttemptId))}
                  data-intake-focus={inspectionReturnFocus(inspection.id, reportAttemptId)}>Investigate problem</Link>
              )}
            </div>
          )}
          {(request || archive) && <div className={styles.inspectionLinks}>
            {request && <Link href={archiveDetailHref("archive-requests", request.id, { driveId: selected.id })}
              onNavigate={() => rememberFocus(`archive:${request.id}`)} data-intake-focus={`archive:${request.id}`}>View Archive Request</Link>}
            {failedJob && request?.id === failedJob.archiveRequestId &&
              <Link href={archiveDetailHref("archive-requests", request.id, {
                driveId: selected.id, attemptId: failedJob.id, focus: `archive:${request.id}:report:${failedJob.id}`,
              })} onNavigate={() => rememberFocus(`archive:${request.id}:report:${failedJob.id}`)}
                data-intake-focus={`archive:${request.id}:report:${failedJob.id}`}>Investigate Archive Job</Link>}
            {archive && <Link href={archiveDetailHref("original-disc-archives", archive.id, { driveId: selected.id })}
              onNavigate={() => rememberFocus(`archive:${archive.id}`)} data-intake-focus={`archive:${archive.id}`}>View Original Disc Archive</Link>}
          </div>}
        </section>
      )}
    </main>
  );
}
