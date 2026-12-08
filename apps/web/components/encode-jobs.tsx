"use client";

import { createMutationKey } from "../lib/mutation-key";

import React, { useCallback, useEffect, useRef, useState } from "react";

import {
  type DiscSelectionId,
  type EncodeJobId,
  type EncodeJobStatus,
  type EncodeQueueHistoryGroup,
  type EncodeSourceDecision,
  type EncodeQueueLogicalJob as LogicalEncodeJob,
  type EncodeCatalogBinding,
  type EncodingProfileId,
} from "@rip-dvd/data-access";
import type { EncodeQueueBindingResolution } from "@rip-dvd/application";
import {
  ENCODE_QUEUE_SEARCH_QUERY_MAX_LENGTH,
  validateEncodeQueueSearchQuery,
} from "@rip-dvd/data-access/encode-queue-search";

import { displayTerm } from "../lib/display-term";
import { isTerminalEncodeJobStatus } from "../lib/encode-job-status";

interface PriorCompletedEncodeJob {
  id: EncodeJobId;
  status: EncodeJobStatus;
  profile: EncodeProfileOption;
}

export interface EncodeSelectionOption extends EncodeCatalogBinding {
  id: DiscSelectionId;
  mediaItemId: string;
  mediaTitle: string;
  mediaYear: number | null;
  sourceDescription: string;
  hasCompletedEncode: boolean;
  priorCompletedJob: PriorCompletedEncodeJob | null;
  logicalJob: LogicalEncodeJob | null;
  suggestedOutputPath: string | null;
  expectedSourceDecision?: EncodeSourceDecision | null;
  bindingBlockingReasons?: readonly { code: string; message: string }[];
  queueAction?: {
    eligible: boolean;
    reason: string | null;
    blockingReasons: readonly {
      code: string;
      message: string;
    }[];
  };
}

export interface EncodeProfileOption {
  id: EncodingProfileId;
  displayName: string;
  version: number;
}

export interface EncodeOptionsPage {
  offset: number;
  limit: number;
  total: number;
  hasPrevious: boolean;
  hasNext: boolean;
}

interface EncodeHistoryCounts {
  notEncoded: number;
  reEncode: number;
}

export type EncodeJobsLoadState =
  | { status: "loading" }
  | { status: "error" }
  | {
      status: "loaded";
      historyGroup: EncodeQueueHistoryGroup;
      query: string;
      counts: EncodeHistoryCounts;
      selections: EncodeSelectionOption[];
      profiles: EncodeProfileOption[];
      page: EncodeOptionsPage;
      profilePage: Omit<EncodeOptionsPage, "total">;
    };

export interface QueueEncodeJobInput extends EncodeCatalogBinding {
  encodingProfileId: EncodingProfileId;
  outputPath: string;
  expectedSourceDecision?: EncodeSourceDecision;
}

export type EncodeWorklistRowStatus =
  | "ready"
  | "queueing"
  | "queued"
  | "failed";

export interface EncodeWorklistRow {
  selection: EncodeSelectionOption;
  outputPath: string;
  status: EncodeWorklistRowStatus;
  error: string | null;
  attemptedProfile: EncodeProfileOption | null;
}

interface EncodeQueueSummary {
  newQueued: number;
  requeued: number;
  unavailable: number;
  failed: number;
}

interface EncodeJobsViewProps {
  state: EncodeJobsLoadState;
  checkedSelections: readonly EncodeSelectionOption[];
  worklistRows: readonly EncodeWorklistRow[];
  queueSummary: EncodeQueueSummary | null;
  profileUnavailable: boolean;
  selectedProfileId: EncodingProfileId | "";
  isSaving: boolean;
  requestError: string | null;
  onToggleSelection(selection: EncodeSelectionOption, checked: boolean): void;
  onAddSelected(): void;
  onWorklistPath(bindingId: string, outputPath: string): void;
  onRemoveWorklistRow(bindingId: string): void;
  onClearWorklist(): void;
  onQueueWorklist(): void;
  onRetry(): void;
  onHistoryGroup(group: EncodeQueueHistoryGroup): void;
  onSearch(query: string): void;
  onProfileChange(profileId: EncodingProfileId | ""): void;
  onSelectionPage(offset: number): void;
  onProfilePage(offset: number): void;
}

interface OptionPagerProps {
  ariaLabel: string;
  isSaving: boolean;
  nextLabel: string;
  onPage(offset: number): void;
  page: Pick<
    EncodeOptionsPage,
    "offset" | "limit" | "hasPrevious" | "hasNext"
  >;
  previousLabel: string;
}

function OptionPager({
  ariaLabel,
  isSaving,
  nextLabel,
  onPage,
  page,
  previousLabel,
}: OptionPagerProps) {
  if (!page.hasPrevious && !page.hasNext) {
    return null;
  }
  return (
    <nav className="profile-actions profile-form" aria-label={ariaLabel}>
      <button
        type="button"
        disabled={isSaving || !page.hasPrevious}
        onClick={() => onPage(Math.max(0, page.offset - page.limit))}
      >
        {previousLabel}
      </button>
      <button
        type="button"
        disabled={isSaving || !page.hasNext}
        onClick={() => onPage(page.offset + page.limit)}
      >
        {nextLabel}
      </button>
    </nav>
  );
}

function mediaDescription(selection: EncodeSelectionOption): string {
  return `${selection.mediaTitle}${
    selection.mediaYear === null ? "" : ` (${selection.mediaYear})`
  } · ${selection.sourceDescription}`;
}

const ACTIVE_ENCODE_JOB_DESCRIPTION: Record<EncodeJobStatus, string | null> = {
  queued: "This Encode Job is already queued.",
  running: "This Encode Job is running and cannot be queued again.",
  cancellation_requested:
    "Cancellation has been requested; this Encode Job cannot be queued again.",
  completed: null,
  failed: null,
  cancelled: null,
};

function activeJobDescription(status: EncodeJobStatus): string {
  return ACTIVE_ENCODE_JOB_DESCRIPTION[status] ??
    "This Encode Job cannot be queued again.";
}

type EncodeWorklistAction =
  | { kind: "enqueue"; label: "New Encode Job" }
  | { kind: "requeue"; label: "Retry" | "Re-encode" }
  | {
      kind: "unavailable";
      label:
        | "Already queued"
        | "Running"
        | "Cancellation requested"
        | "Cleanup in progress"
        | "Recovery in progress"
        | "Output unavailable"
        | "Source unavailable";
      reason: string;
    };

function worklistAction(
  selection: Pick<EncodeSelectionOption, "logicalJob" | "queueAction" | "bindingBlockingReasons">,
): EncodeWorklistAction {
  const blockingReasons = selection.bindingBlockingReasons ?? selection.queueAction?.blockingReasons;
  const recoveryConflict = blockingReasons?.find(
    ({ code }) => code === "ENCODE_WORK_CONFLICT",
  );
  if (recoveryConflict !== undefined) {
    return {
      kind: "unavailable",
      label: "Recovery in progress",
      reason: recoveryConflict.message,
    };
  }
  const outputBlocker = blockingReasons?.find(({ code }) =>
    code === "ENCODE_OUTPUT_PATH_UNAVAILABLE" || code === "ENCODE_OUTPUT_PATH_RESERVED");
  if (outputBlocker) {
    return { kind: "unavailable", label: "Output unavailable", reason: outputBlocker.message };
  }
  if (selection.bindingBlockingReasons?.length) {
    return {
      kind: "unavailable",
      label: "Source unavailable",
      reason: selection.bindingBlockingReasons.map(({ message }) => message).join(" "),
    };
  }
  const job = selection.logicalJob;
  if (job === null) {
    return { kind: "enqueue", label: "New Encode Job" };
  }
  if (isTerminalEncodeJobStatus(job.status) && !job.queueAvailable) {
    return {
      kind: "unavailable",
      label: "Cleanup in progress",
      reason: activeJobDescription(job.status),
    };
  }
  switch (job.status) {
    case "failed":
    case "cancelled":
      return { kind: "requeue", label: "Retry" };
    case "completed":
      return { kind: "requeue", label: "Re-encode" };
    case "queued":
      return {
        kind: "unavailable",
        label: "Already queued",
        reason: activeJobDescription(job.status),
      };
    case "running":
      return {
        kind: "unavailable",
        label: "Running",
        reason: activeJobDescription(job.status),
      };
    case "cancellation_requested":
      return {
        kind: "unavailable",
        label: "Cancellation requested",
        reason: activeJobDescription(job.status),
      };
  }
}

function rowIsUnresolved(row: EncodeWorklistRow): boolean {
  return row.status === "ready" || row.status === "failed";
}

function rowIsActionable(row: EncodeWorklistRow): boolean {
  return rowIsUnresolved(row) &&
    worklistAction(row.selection).kind !== "unavailable";
}

function worklistStatusLabel(status: EncodeWorklistRowStatus): string {
  switch (status) {
    case "ready":
      return "Ready";
    case "queueing":
      return "Queueing";
    case "queued":
      return "Queued";
    case "failed":
      return "Failed";
  }
}

function countLabel(count: number, singular: string, plural: string): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

function EncodeSelectionSearch({
  isSaving,
  onSearch,
  searchError,
  searchQuery,
  setSearchError,
  setSearchQuery,
  state,
}: {
  isSaving: boolean;
  onSearch(query: string): void;
  searchError: string | null;
  searchQuery: string;
  setSearchError(error: string | null): void;
  setSearchQuery(query: string): void;
  state: Extract<EncodeJobsLoadState, { status: "loaded" }>;
}) {
  return (
    <form
      className="encode-selection-search"
      role="search"
      onSubmit={(event) => {
        event.preventDefault();
        const value = new FormData(event.currentTarget).get("selectionQuery");
        const query = typeof value === "string" ? value.trim() : "";
        if (query === "") {
          setSearchError(null);
          if (state.query !== "") {
            onSearch("");
          }
          return;
        }
        const validation = validateEncodeQueueSearchQuery(query);
        if (!validation.valid) {
          setSearchError(
            validation.reason === "too_long"
              ? `Search must be ${ENCODE_QUEUE_SEARCH_QUERY_MAX_LENGTH} characters or fewer.`
              : "Enter letters or numbers to search.",
          );
          return;
        }
        setSearchError(null);
        if (validation.query !== state.query) {
          onSearch(validation.query);
        }
      }}
    >
      <label>
        Search reviewed Disc Selections
        <input
          type="search"
          name="selectionQuery"
          maxLength={ENCODE_QUEUE_SEARCH_QUERY_MAX_LENGTH}
          value={searchQuery}
          aria-describedby={
            searchError === null ? undefined : "encode-selection-search-error"
          }
          aria-invalid={searchError !== null}
          disabled={isSaving}
          onChange={(event) => {
            setSearchQuery(event.currentTarget.value);
            setSearchError(null);
          }}
        />
        {searchError === null ? null : (
          <span id="encode-selection-search-error" role="alert">
            {searchError}
          </span>
        )}
      </label>
      <button
        type="submit"
        disabled={isSaving || searchQuery.trim() === state.query}
      >
        Search
      </button>
      {state.query === "" ? null : (
        <button
          type="button"
          disabled={isSaving}
          onClick={() => {
            setSearchQuery("");
            setSearchError(null);
            onSearch("");
          }}
        >
          Clear search
        </button>
      )}
    </form>
  );
}

function EncodeSelectionPicker({
  checkedBindingIds,
  checkedSelectionCount,
  isSaving,
  onAddSelected,
  onToggleSelection,
  selections,
  visibleSelectedProfileId,
  worklistSelectionIds,
}: {
  checkedBindingIds: ReadonlySet<string>;
  checkedSelectionCount: number;
  isSaving: boolean;
  onAddSelected(): void;
  onToggleSelection(selection: EncodeSelectionOption, checked: boolean): void;
  selections: readonly EncodeSelectionOption[];
  visibleSelectedProfileId: EncodingProfileId | "";
  worklistSelectionIds: ReadonlySet<DiscSelectionId>;
}) {
  return (
    <>
      <ul className="encode-picker-results">
        {selections.map((selection) => {
          const isInWorklist = worklistSelectionIds.has(selection.id);
          const existingJob = selection.logicalJob;
          const action = worklistAction(selection);
          return (
            <li key={selection.bindingId}>
              <label>
                <input
                  type="checkbox"
                  aria-label={`Select ${mediaDescription(selection)}`}
                  checked={checkedBindingIds.has(selection.bindingId)}
                  disabled={
                    isSaving ||
                    isInWorklist ||
                    visibleSelectedProfileId === ""
                  }
                  onChange={(event) =>
                    onToggleSelection(selection, event.currentTarget.checked)}
                />
                <span>
                  <strong>{mediaDescription(selection)}</strong>
                  <small>
                    {action.label}
                    {isInWorklist ? " · In worklist" : ""}
                  </small>
                  {selection.priorCompletedJob === null ? null : (
                    <small>
                      Previously: {selection.priorCompletedJob.profile.displayName}, version {selection.priorCompletedJob.profile.version} · {displayTerm(
                        selection.priorCompletedJob.status,
                      )}
                    </small>
                  )}
                  {existingJob === null ? null : (
                    <small>
                      Reserved final output: {existingJob.outputPath}
                    </small>
                  )}
                  {action.kind === "unavailable"
                    ? <small>{action.reason}</small>
                    : null}
                </span>
              </label>
            </li>
          );
        })}
      </ul>
      <button
        type="button"
        className="encode-add-selected"
        disabled={
          isSaving ||
          checkedSelectionCount === 0 ||
          visibleSelectedProfileId === ""
        }
        onClick={onAddSelected}
      >
        <span>Add selected to worklist</span>
        <span>{checkedSelectionCount} selected</span>
      </button>
    </>
  );
}

function EncodeWorklistPanel({
  isSaving,
  onClear,
  onPath,
  onRemove,
  rows,
}: {
  isSaving: boolean;
  onClear(): void;
  onPath(bindingId: string, outputPath: string): void;
  onRemove(bindingId: string): void;
  rows: readonly EncodeWorklistRow[];
}) {
  return (
    <section
      className="encode-worklist-panel"
      aria-labelledby="encode-worklist-title"
    >
      <header>
        <div>
          <p className="section-eyebrow">In-memory worklist</p>
          <h3 id="encode-worklist-title">Encode worklist</h3>
        </div>
        <button
          type="button"
          disabled={isSaving || rows.length === 0}
          onClick={onClear}
        >
          Clear entire worklist
        </button>
      </header>

      {rows.length === 0 ? (
        <div className="encode-worklist-empty">
          Check Disc Selections, then add them to the worklist.
        </div>
      ) : (
        <table className="encode-worklist-table">
          <thead>
            <tr>
              <th scope="col">Media Item</th>
              <th scope="col">Disc Selection</th>
              <th scope="col">Intent</th>
              <th scope="col">Final output path</th>
              <th scope="col">Outcome</th>
              <th scope="col">Actions</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => {
              const title = row.selection.mediaTitle;
              const logicalJob = row.selection.logicalJob;
              const action = worklistAction(row.selection);
              return (
                <tr key={row.selection.bindingId}>
                  <td data-label="Media Item">
                    <strong>{title}</strong>
                    {row.selection.mediaYear === null
                      ? null
                      : <span>{row.selection.mediaYear}</span>}
                  </td>
                  <td data-label="Disc Selection">
                    {row.selection.sourceDescription}
                    {row.selection.priorCompletedJob === null ? null : (
                      <span>
                        {row.selection.priorCompletedJob.profile.displayName}, version {row.selection.priorCompletedJob.profile.version} · {displayTerm(
                          row.selection.priorCompletedJob.status,
                        )}
                      </span>
                    )}
                  </td>
                  <td data-label="Intent">
                    <strong>{action.label}</strong>
                    {action.kind === "unavailable"
                      ? <span>{action.reason}</span>
                      : null}
                  </td>
                  <td data-label="Final output path">
                    <label>
                      <span className="visually-hidden">
                        Final output path for {title}
                      </span>
                      <input
                        type="text"
                        required
                        maxLength={4096}
                        aria-label={`Final output path for ${title}`}
                        value={row.outputPath}
                        readOnly={
                          isSaving ||
                          row.status === "queued" ||
                          logicalJob !== null
                        }
                        onChange={(event) =>
                          onPath(row.selection.bindingId, event.currentTarget.value)}
                      />
                    </label>
                    {logicalJob === null
                      ? row.selection.hasCompletedEncode
                        ? (
                          <span>
                            This profile will create a new logical Encode Job.
                            Choose an unreserved output. It cannot replace
                            another logical job's final output.
                          </span>
                        )
                        : null
                      : (
                        <span>
                          The existing logical Encode Job retains this output
                          reservation.
                        </span>
                      )}
                  </td>
                  <td data-label="Outcome" aria-live="polite">
                    <strong>{worklistStatusLabel(row.status)}</strong>
                    {row.attemptedProfile === null ? null : (
                      <span>
                        {row.attemptedProfile.displayName}, version {row.attemptedProfile.version}
                      </span>
                    )}
                    {row.error === null ? null : (
                      <span className="encode-row-error" role="alert">
                        {row.error}
                      </span>
                    )}
                  </td>
                  <td data-label="Actions">
                    <button
                      type="button"
                      disabled={isSaving}
                      aria-label={`Remove ${title} from worklist`}
                      onClick={() => onRemove(row.selection.bindingId)}
                    >
                      Remove
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </section>
  );
}

export function EncodeJobsView({
  state,
  checkedSelections,
  worklistRows,
  queueSummary,
  profileUnavailable,
  selectedProfileId,
  isSaving,
  requestError,
  onToggleSelection,
  onAddSelected,
  onWorklistPath,
  onRemoveWorklistRow,
  onClearWorklist,
  onQueueWorklist,
  onRetry,
  onHistoryGroup,
  onSearch,
  onProfileChange,
  onSelectionPage,
  onProfilePage,
}: EncodeJobsViewProps) {
  const [searchQuery, setSearchQuery] = useState(
    state.status === "loaded" ? state.query : "",
  );
  const [searchError, setSearchError] = useState<string | null>(null);
  const visibleSelectedProfileId = state.status === "loaded" &&
      state.profiles.some((profile) => profile.id === selectedProfileId)
    ? selectedProfileId
    : "";
  const loadedQuery = state.status === "loaded" ? state.query : null;
  const groupTotal = state.status !== "loaded"
    ? 0
    : state.historyGroup === "not_encoded"
    ? state.counts.notEncoded
    : state.counts.reEncode;
  const groupLabel = state.status === "loaded" &&
      state.historyGroup === "re_encode"
    ? "re-encode"
    : "not encoded";

  useEffect(() => {
    if (loadedQuery !== null) {
      setSearchQuery(loadedQuery);
      setSearchError(null);
    }
  }, [loadedQuery]);

  const checkedBindingIds = new Set(
    checkedSelections.map((selection) => selection.bindingId),
  );
  const worklistSelectionIds = new Set(
    worklistRows.map((row) => row.selection.id),
  );
  const failedRows = worklistRows.filter((row) =>
    row.status === "failed" && rowIsActionable(row)
  );
  const readyRows = worklistRows.filter((row) =>
    row.status === "ready" && rowIsActionable(row)
  );
  const actionableCount = failedRows.length > 0
    ? failedRows.length
    : readyRows.length;
  const queueButtonLabel = failedRows.length > 0
    ? `Retry ${countLabel(failedRows.length, "failed Encode Job", "failed Encode Jobs")}`
    : `Queue ${countLabel(actionableCount, "Encode Job", "Encode Jobs")}`;

  return (
    <section
      className="encoding-profiles encode-jobs-manager"
      aria-labelledby="queue-encode-jobs-title"
    >
      <header className="profiles-header">
        <div>
          <p className="section-eyebrow">Reviewed catalog</p>
          <h2 id="queue-encode-jobs-title">Queue Encode Jobs</h2>
          <p>
            Build one worklist from new and previously encoded Disc Selections.
            The selected Encoding Profile resolves each row's queue action.
          </p>
        </div>
      </header>

      {requestError ? (
        <div className="section-message section-error" role="alert">
          {requestError}
        </div>
      ) : null}

      {state.status === "loading" ? (
        <div className="section-message" aria-live="polite">
          Loading encoding options…
        </div>
      ) : state.status === "error" ? (
        <div className="section-message section-error" role="status">
          <span>Encoding options are unavailable. </span>
          <button type="button" onClick={onRetry}>Try again</button>
        </div>
      ) : (
        <>
          <div className="encode-worklist-toolbar">
            <label>
              Worklist Encoding Profile
              <select
                name="encodingProfileId"
                required
                value={visibleSelectedProfileId}
                disabled={state.profiles.length === 0 || isSaving}
                onChange={(event) =>
                  onProfileChange(
                    event.currentTarget.value as EncodingProfileId | "",
                  )}
              >
                <option value="" disabled>Select an active profile</option>
                {state.profiles.map((profile) => (
                  <option key={profile.id} value={profile.id}>
                    {`${profile.displayName} · Version ${profile.version}`}
                  </option>
                ))}
              </select>
            </label>
            <div className="encode-worklist-queue-action">
              <span>
                {visibleSelectedProfileId === ""
                  ? "Choose one active profile before selecting Disc Selections."
                  : "The selected profile applies to every actionable row."}
              </span>
              <button
                type="button"
                disabled={
                  isSaving ||
                  actionableCount === 0 ||
                  visibleSelectedProfileId === ""
                }
                onClick={onQueueWorklist}
              >
                {isSaving && actionableCount > 0
                  ? `Queueing ${countLabel(actionableCount, "Encode Job", "Encode Jobs")}…`
                  : queueButtonLabel}
              </button>
            </div>
          </div>

          {profileUnavailable && worklistRows.length > 0 ? (
            <div className="section-message section-error" role="alert">
              The selected Encoding Profile is no longer available. Your
              worklist is intact. Choose a replacement profile before queueing.
            </div>
          ) : null}

          {queueSummary === null ? null : (
            <div className="section-message" role="status" aria-live="polite">
              {countLabel(
                queueSummary.newQueued,
                "new job queued",
                "new jobs queued",
              )}. {countLabel(
                queueSummary.requeued,
                "retry or re-encode queued",
                "retries or re-encodes queued",
              )}. {countLabel(
                queueSummary.unavailable,
                "row unavailable",
                "rows unavailable",
              )}. {queueSummary.failed} failed.
            </div>
          )}

          <div className="encode-workspace">
            <section
              className="encode-picker-panel"
              aria-labelledby="encode-picker-title"
            >
              <header>
                <div>
                  <p className="section-eyebrow">Disc Selection picker</p>
                  <h3 id="encode-picker-title">Choose reviewed media</h3>
                </div>
                <span>{checkedSelections.length} selected</span>
              </header>

              <div className="encode-history-picker">
                <div
                  role="group"
                  aria-label="Encode history"
                  className="encode-history-groups"
                >
                  <button
                    type="button"
                    aria-pressed={state.historyGroup === "not_encoded"}
                    disabled={isSaving}
                    onClick={() => onHistoryGroup("not_encoded")}
                  >
                    <span>Not encoded</span>
                    <span>{state.counts.notEncoded}</span>
                  </button>
                  <button
                    type="button"
                    aria-pressed={state.historyGroup === "re_encode"}
                    disabled={isSaving}
                    onClick={() => onHistoryGroup("re_encode")}
                  >
                    <span>Re-encode</span>
                    <span>{state.counts.reEncode}</span>
                  </button>
                </div>
                <p aria-live="polite">
                  {state.query === ""
                    ? `Showing ${state.selections.length} of ${state.page.total} ${groupLabel} Disc Selections.`
                    : `Showing ${state.selections.length} of ${state.page.total} matches in ${groupTotal} ${groupLabel} Disc Selections.`}
                </p>
              </div>

              <EncodeSelectionSearch
                isSaving={isSaving}
                onSearch={onSearch}
                searchError={searchError}
                searchQuery={searchQuery}
                setSearchError={setSearchError}
                setSearchQuery={setSearchQuery}
                state={state}
              />

              <EncodeSelectionPicker
                checkedSelectionCount={checkedSelections.length}
                checkedBindingIds={checkedBindingIds}
                isSaving={isSaving}
                onAddSelected={onAddSelected}
                onToggleSelection={onToggleSelection}
                selections={state.selections}
                visibleSelectedProfileId={visibleSelectedProfileId}
                worklistSelectionIds={worklistSelectionIds}
              />

              {state.selections.length === 0 ? (
                <div className="section-message" role="status">
                  {state.query !== "" && groupTotal > 0
                    ? `No Disc Selections match "${state.query}" in ${
                      state.historyGroup === "not_encoded"
                        ? "Not encoded"
                        : "Re-encode"
                    }.`
                    : state.historyGroup === "not_encoded"
                    ? "No not-encoded Disc Selections are available."
                    : "No Disc Selections are available for re-encoding."}
                </div>
              ) : null}
              <OptionPager
                ariaLabel="Encode selection pages"
                isSaving={isSaving}
                nextLabel="Next reviewed selections"
                onPage={onSelectionPage}
                page={state.page}
                previousLabel="Previous reviewed selections"
              />
            </section>

            <EncodeWorklistPanel
              isSaving={isSaving}
              onClear={onClearWorklist}
              onPath={onWorklistPath}
              onRemove={onRemoveWorklistRow}
              rows={worklistRows}
            />
          </div>

          {state.profiles.length === 0 ? (
            <div className="section-message" role="status">
              No active DVD video Encoding Profiles are available.
            </div>
          ) : null}
          <OptionPager
            ariaLabel="Encode profile pages"
            isSaving={isSaving}
            nextLabel="Next active profiles"
            onPage={onProfilePage}
            page={state.profilePage}
            previousLabel="Previous active profiles"
          />
        </>
      )}
    </section>
  );
}

type EncodeJobsFetch = (
  input: RequestInfo | URL,
  init?: RequestInit,
) => Promise<Response>;

async function errorMessage(response: Response, fallback: string) {
  try {
    const body: unknown = await response.json();
    if (typeof body === "object" && body !== null && "error" in body) {
      const error = body.error;
      const message = typeof error === "string"
        ? error
        : typeof error === "object" && error !== null && "message" in error &&
            typeof error.message === "string"
        ? error.message
        : null;
      if (message !== null && message.trim() !== "") {
        return message.trim().slice(0, 512);
      }
    }
  } catch {
    // Keep the bounded fallback for non-JSON responses.
  }
  return fallback;
}

interface EncodeJobOptionsRequest {
  selectionOffset: number;
  profileOffset: number;
  historyGroup: EncodeQueueHistoryGroup;
  query?: string;
  encodingProfileId?: EncodingProfileId;
}

class EncodeJobOptionsRequestError extends Error {
  constructor(readonly status: number) {
    super("Encoding options request failed");
  }
}

export async function requestEncodeJobOptions(
  request: EncodeJobOptionsRequest,
  fetcher: EncodeJobsFetch = fetch,
): Promise<Extract<EncodeJobsLoadState, { status: "loaded" }>> {
  const parameters = new URLSearchParams({
    historyGroup: request.historyGroup,
    selectionOffset: String(request.selectionOffset),
    profileOffset: String(request.profileOffset),
  });
  if (request.query?.trim()) {
    parameters.set("query", request.query.trim());
  }
  if (request.encodingProfileId !== undefined) {
    parameters.set("encodingProfileId", request.encodingProfileId);
  }
  const response = await fetcher(`/api/encode-jobs?${parameters}`, {
    cache: "no-store",
    headers: { Accept: "application/json" },
  });
  if (!response.ok) {
    throw new EncodeJobOptionsRequestError(response.status);
  }
  const body = await response.json() as Omit<
    Extract<EncodeJobsLoadState, { status: "loaded" }>,
    "status"
  >;
  return {
    status: "loaded",
    ...body,
    query: typeof body.query === "string" ? body.query : "",
  };
}

export async function requestQueueLogicalJobResolutions(
  bindings: readonly EncodeCatalogBinding[],
  encodingProfileId: EncodingProfileId,
  fetcher: EncodeJobsFetch = fetch,
): Promise<EncodeQueueBindingResolution[]> {
  const parameters = new URLSearchParams({ encodingProfileId });
  for (const { bindingId, completedRevisionId } of bindings) {
    parameters.append("resolveBindingId", bindingId);
    parameters.append("resolveCompletedRevisionId", completedRevisionId);
  }
  const response = await fetcher(`/api/encode-jobs?${parameters}`, {
    cache: "no-store",
    headers: { Accept: "application/json" },
  });
  if (!response.ok) {
    throw new Error(
      await errorMessage(response, "Encode Job resolution failed"),
    );
  }
  const body = await response.json() as {
    resolvedBindings: EncodeQueueBindingResolution[];
  };
  return body.resolvedBindings;
}

const pendingEncodeEnqueueKeys = new Map<string, string>();
const pendingEncodeRequeueBodies = new Map<EncodeJobId, EncodeCatalogBinding & {
  action: "requeue";
  encodeJobId: EncodeJobId;
  mutationKey: string;
  expectedRevision: string;
  acknowledgeReplacement: boolean;
  expectedSourceDecision?: unknown;
}>();
const pendingEncodeCancellationKeys = new Map<EncodeJobId, string>();

function isDefinitiveMutationRejection(response: Response): boolean {
  return response.status === 400 || response.status === 404 ||
    response.status === 409;
}

export async function queueEncodeJob(
  input: QueueEncodeJobInput,
  fetcher: EncodeJobsFetch = fetch,
): Promise<LogicalEncodeJob> {
  const signature = JSON.stringify(input);
  const mutationKey = pendingEncodeEnqueueKeys.get(signature) ??
    createMutationKey();
  pendingEncodeEnqueueKeys.set(signature, mutationKey);
  const response = await fetcher("/api/encode-jobs", {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ ...input, mutationKey }),
  });
  if (!response.ok) {
    if (isDefinitiveMutationRejection(response)) {
      pendingEncodeEnqueueKeys.delete(signature);
    }
    throw new Error(await errorMessage(response, "Encode Job queueing failed"));
  }
  const body = await response.json() as {
    job: Omit<LogicalEncodeJob, "queueAvailable">;
  };
  pendingEncodeEnqueueKeys.delete(signature);
  return {
    ...body.job,
    queueAvailable: false,
  };
}

async function requestEncodeJobRequeue(
  encodeJobId: EncodeJobId,
  fetcher: EncodeJobsFetch = fetch,
  binding?: EncodeCatalogBinding,
): Promise<Response> {
  let mutationBody = pendingEncodeRequeueBodies.get(encodeJobId);
  const bindingChanged = (current: EncodeCatalogBinding) => binding &&
    (binding.bindingId !== current.bindingId || binding.completedRevisionId !== current.completedRevisionId);
  if (mutationBody && bindingChanged(mutationBody)) {
    throw new Error("Resolve the earlier Encode Job retry before queueing this binding.");
  }
  if (mutationBody === undefined) {
    const previewResponse = await fetcher("/api/encode-jobs", {
      method: "PATCH",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        action: "preview_requeue", encodeJobId,
        bindingId: binding?.bindingId, completedRevisionId: binding?.completedRevisionId,
      }),
    });
    if (!previewResponse.ok) {
      throw new Error(await errorMessage(
        previewResponse,
        "Encode Job retry preview failed",
      ));
    }
    const { preview } = await previewResponse.json() as {
      preview: {
        revision: string;
        acknowledgementRequired: boolean;
        outputPath: string | null;
        bindingId: string | null;
        completedRevisionId: string | null;
        expectedSourceDecision?: unknown;
        available?: boolean;
        blockingReasons?: { message: string }[];
      };
    };
    if (preview.available === false) {
      throw new Error(preview.blockingReasons?.map((reason) => reason.message).join(" ") || "Encode source is unavailable");
    }
    if (preview.bindingId == null || preview.completedRevisionId == null) {
      throw new Error("The Encode Job has no current playback binding.");
    }
    if (bindingChanged({ bindingId: preview.bindingId, completedRevisionId: preview.completedRevisionId })) {
      throw new Error("The playback binding changed. Choose the current selection again.");
    }
    if (preview.acknowledgementRequired && !window.confirm(
      `Re-encode and replace the existing output at ${preview.outputPath}?`,
    )) {
      throw new Error("Encode Job replacement was not acknowledged");
    }
    mutationBody = {
      action: "requeue",
      encodeJobId,
      mutationKey: createMutationKey(),
      expectedRevision: preview.revision,
      bindingId: preview.bindingId,
      completedRevisionId: preview.completedRevisionId,
      acknowledgeReplacement: preview.acknowledgementRequired,
      ...(preview.expectedSourceDecision == null ? {} : { expectedSourceDecision: preview.expectedSourceDecision }),
    };
    pendingEncodeRequeueBodies.set(encodeJobId, mutationBody);
  }
  const response = await fetcher("/api/encode-jobs", {
    method: "PATCH",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
    },
    body: JSON.stringify(mutationBody),
  });
  if (!response.ok) {
    if (isDefinitiveMutationRejection(response)) {
      pendingEncodeRequeueBodies.delete(encodeJobId);
    }
    throw new Error(await errorMessage(response, "Encode Job retry failed"));
  }
  return response;
}

async function requeueEncodeJob(
  encodeJobId: EncodeJobId,
  binding: EncodeCatalogBinding,
): Promise<LogicalEncodeJob> {
  const response = await requestEncodeJobRequeue(encodeJobId, fetch, binding);
  const body = await response.json() as {
    job: Omit<LogicalEncodeJob, "queueAvailable">;
  };
  pendingEncodeRequeueBodies.delete(encodeJobId);
  return { ...body.job, queueAvailable: false };
}

export async function retryEncodeJob(
  encodeJobId: EncodeJobId,
  fetcher: EncodeJobsFetch = fetch,
): Promise<void> {
  await requestEncodeJobRequeue(encodeJobId, fetcher);
  pendingEncodeRequeueBodies.delete(encodeJobId);
}

export async function cancelEncodeJob(
  encodeJobId: EncodeJobId,
  fetcher: EncodeJobsFetch = fetch,
): Promise<void> {
  const mutationKey = pendingEncodeCancellationKeys.get(encodeJobId) ??
    createMutationKey();
  pendingEncodeCancellationKeys.set(encodeJobId, mutationKey);
  const response = await fetcher("/api/encode-jobs", {
    method: "PATCH",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ action: "cancel", encodeJobId, mutationKey }),
  });
  if (!response.ok) {
    if (isDefinitiveMutationRejection(response)) {
      pendingEncodeCancellationKeys.delete(encodeJobId);
    }
    throw new Error(
      await errorMessage(response, "Encode Job cancellation failed"),
    );
  }
  pendingEncodeCancellationKeys.delete(encodeJobId);
}

function useEncodeWorklist({
  isSaving,
  load,
  onChanged,
  selectedProfileId,
  setIsSaving,
  setRequestError,
  state,
}: {
  isSaving: boolean;
  load(): Promise<void>;
  onChanged(): void;
  selectedProfileId: EncodingProfileId | "";
  setIsSaving(saving: boolean): void;
  setRequestError(error: string | null): void;
  state: EncodeJobsLoadState;
}) {
  const [checkedSelections, setCheckedSelections] = useState<
    EncodeSelectionOption[]
  >([]);
  const [rows, setRows] = useState<EncodeWorklistRow[]>([]);
  const [summary, setSummary] = useState<EncodeQueueSummary | null>(null);

  function updateRow(
    bindingId: string,
    update: Partial<Omit<EncodeWorklistRow, "selection">>,
  ) {
    setRows((current) => current.map((row) =>
      row.selection.bindingId === bindingId ? { ...row, ...update } : row
    ));
  }

  function markRowQueued(
    bindingId: string,
    logicalJob: LogicalEncodeJob,
    profile: EncodeProfileOption,
  ) {
    setRows((current) => current.map((row) =>
      row.selection.bindingId === bindingId
        ? {
            ...row,
            selection: { ...row.selection, logicalJob },
            outputPath: logicalJob.outputPath,
            status: "queued",
            error: null,
            attemptedProfile: profile,
          }
        : row
    ));
  }

  function applyResolutions(
    resolutions: readonly EncodeQueueBindingResolution[],
  ) {
    const results = new Map(resolutions.map((result) => [result.bindingId, result]));
    const apply = (selection: EncodeSelectionOption) => {
      const result = results.get(selection.bindingId);
      if (!result || result.completedRevisionId !== selection.completedRevisionId) return selection;
      return { ...selection, logicalJob: result.logicalJob, bindingBlockingReasons: result.blockingReasons,
        expectedSourceDecision: result.current?.expectedSourceDecision ?? null };
    };
    setCheckedSelections((current) => current.map(apply));
    setRows((current) => current.map((row) => {
      if (!rowIsUnresolved(row)) return row;
      const selection = apply(row.selection);
      return {
        ...row,
        selection,
        outputPath: selection.logicalJob?.outputPath ??
          (row.selection.logicalJob === null
            ? row.outputPath
            : row.selection.suggestedOutputPath ?? ""),
      };
    }));
    setSummary(null);
  }

  async function queueRows() {
    if (isSaving || state.status !== "loaded") {
      return;
    }
    const profile = state.profiles.find(
      (candidate) => candidate.id === selectedProfileId,
    );
    if (profile === undefined) {
      return;
    }
    const failedRows = rows.filter((row) =>
      row.status === "failed" && rowIsActionable(row)
    );
    const actionableRows = failedRows.length > 0
      ? failedRows
      : rows.filter((row) => row.status === "ready" && rowIsActionable(row));
    if (actionableRows.length === 0) {
      return;
    }

    setIsSaving(true);
    setRequestError(null);
    setSummary(null);
    let newQueued = 0;
    let requeued = 0;
    let failed = 0;
    const unavailable = rows.filter((row) =>
      rowIsUnresolved(row) &&
      worklistAction(row.selection).kind === "unavailable"
    ).length;
    try {
      for (const row of actionableRows) {
        updateRow(row.selection.bindingId, {
          status: "queueing",
          error: null,
          attemptedProfile: profile,
        });
        try {
          const action = worklistAction(row.selection);
          let queuedJob: LogicalEncodeJob;
          if (action.kind === "enqueue") {
            queuedJob = await queueEncodeJob({
              bindingId: row.selection.bindingId,
              completedRevisionId: row.selection.completedRevisionId,
              encodingProfileId: profile.id,
              outputPath: row.outputPath.trim(),
              ...(row.selection.expectedSourceDecision ? { expectedSourceDecision: row.selection.expectedSourceDecision } : {}),
            });
            if (queuedJob.status !== "queued") {
              throw new Error(
                `The selected profile already has an Encode Job with ${displayTerm(queuedJob.status).toLowerCase()} status. Refresh the worklist before trying again.`,
              );
            }
            newQueued += 1;
          } else if (action.kind === "requeue") {
            const logicalJob = row.selection.logicalJob;
            if (logicalJob === null) {
              throw new Error("Encode Job resolution changed before queueing");
            }
            queuedJob = await requeueEncodeJob(logicalJob.id, row.selection);
            if (queuedJob.status !== "queued") {
              throw new Error(
                `The Encode Job has ${displayTerm(queuedJob.status).toLowerCase()} status after requeueing. Refresh the worklist before trying again.`,
              );
            }
            requeued += 1;
          } else {
            throw new Error("Encode Job is no longer actionable");
          }
          markRowQueued(row.selection.bindingId, queuedJob, profile);
        } catch (error) {
          failed += 1;
          updateRow(row.selection.bindingId, {
            status: "failed",
            error: error instanceof Error
              ? error.message.slice(0, 512)
              : "Encode Job queueing failed",
            attemptedProfile: profile,
          });
        }
      }
      setSummary({ newQueued, requeued, unavailable, failed });
      await load();
      onChanged();
    } finally {
      setIsSaving(false);
    }
  }

  return {
    checkedSelections,
    rows,
    summary,
    applyResolutions,
    addChecked() {
      setRows((current) => {
        const existingIds = new Set(current.map((row) => row.selection.id));
        return [
          ...current,
          ...checkedSelections.flatMap((selection) =>
            existingIds.has(selection.id)
              ? []
              : [{
                  selection,
                  outputPath: selection.logicalJob?.outputPath ??
                    selection.suggestedOutputPath ?? "",
                  status: "ready" as const,
                  error: null,
                  attemptedProfile: null,
                }]
          ),
        ];
      });
      setCheckedSelections([]);
      setSummary(null);
    },
    clear() {
      setRows([]);
      setSummary(null);
    },
    queue: () => void queueRows(),
    remove(bindingId: string) {
      setRows((current) =>
        current.filter((row) => row.selection.bindingId !== bindingId)
      );
    },
    setPath(bindingId: string, outputPath: string) {
      setRows((current) => current.map((row) =>
        row.selection.bindingId === bindingId &&
          row.selection.logicalJob === null &&
          rowIsUnresolved(row)
          ? { ...row, outputPath }
          : row
      ));
    },
    toggle(selection: EncodeSelectionOption, checked: boolean) {
      setCheckedSelections((current) => checked
        ? [...current.filter((candidate) => candidate.id !== selection.id), selection]
        : current.filter((candidate) => candidate.bindingId !== selection.bindingId));
    },
  };
}

export function EncodeJobsManager({
  onChanged,
  revision = 0,
}: {
  onChanged(): void;
  revision?: number;
}) {
  const [state, setState] = useState<EncodeJobsLoadState>({ status: "loading" });
  const [historyGroup, setHistoryGroup] = useState<EncodeQueueHistoryGroup>(
    "not_encoded",
  );
  const [selectedProfileId, setSelectedProfileId] = useState<
    EncodingProfileId | ""
  >("");
  const [selectionViews, setSelectionViews] = useState<Record<
    EncodeQueueHistoryGroup,
    { query: string; selectionOffset: number }
  >>({
    not_encoded: { query: "", selectionOffset: 0 },
    re_encode: { query: "", selectionOffset: 0 },
  });
  const [profileOffset, setProfileOffset] = useState(0);
  const [isSaving, setIsSaving] = useState(false);
  const [requestError, setRequestError] = useState<string | null>(null);
  const [profileUnavailable, setProfileUnavailable] = useState(false);
  const loadVersion = useRef(0);
  const selectionView = selectionViews[historyGroup];

  const load = useCallback(async () => {
    const version = loadVersion.current + 1;
    loadVersion.current = version;
    try {
      const loaded = await requestEncodeJobOptions({
        selectionOffset: selectionView.selectionOffset,
        profileOffset,
        historyGroup,
        query: selectionView.query,
        encodingProfileId: selectedProfileId || undefined,
      });
      if (loadVersion.current === version) {
        if (
          loaded.page.offset > 0 &&
          loaded.page.offset >= loaded.page.total
        ) {
          setSelectionViews((current) => ({
            ...current,
            [historyGroup]: {
              ...current[historyGroup],
              selectionOffset: 0,
            },
          }));
          setRequestError(null);
          return;
        }
        setState(loaded);
        setRequestError(null);
        if (selectedProfileId !== "") {
          setProfileUnavailable(false);
        }
      }
    } catch (error) {
      if (loadVersion.current === version) {
        if (
          selectedProfileId !== "" &&
          error instanceof EncodeJobOptionsRequestError &&
          error.status === 404
        ) {
          setProfileUnavailable(true);
          setSelectedProfileId("");
          setProfileOffset(0);
          setState({ status: "loading" });
        } else {
          setState({ status: "error" });
        }
      }
    }
  }, [
    historyGroup,
    profileOffset,
    revision,
    selectedProfileId,
    selectionView.query,
    selectionView.selectionOffset,
  ]);

  useEffect(() => {
    const reload = () => {
      setState({ status: "loading" });
      void load();
    };
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) reload();
    };
    reload();
    window.addEventListener("pageshow", onPageShow);
    return () => {
      window.removeEventListener("pageshow", onPageShow);
      loadVersion.current += 1;
    };
  }, [load]);

  const worklist = useEncodeWorklist({
    isSaving,
    load,
    onChanged,
    selectedProfileId,
    setIsSaving,
    setRequestError,
    state,
  });

  async function changeProfile(profileId: EncodingProfileId | "") {
    const preservedSelections = [
      ...worklist.checkedSelections,
      ...worklist.rows
        .filter(rowIsUnresolved)
        .map((row) => row.selection),
    ];
    if (profileId === "" || preservedSelections.length === 0) {
      setProfileUnavailable(false);
      setRequestError(null);
      setSelectedProfileId(profileId);
      return;
    }

    setIsSaving(true);
    setRequestError(null);
    try {
      const bindings = [...new Map(preservedSelections.map((selection) => [selection.bindingId, selection])).values()];
      const resolutions: EncodeQueueBindingResolution[] = [];
      for (let offset = 0; offset < bindings.length; offset += 100) {
        resolutions.push(...await requestQueueLogicalJobResolutions(
          bindings.slice(offset, offset + 100),
          profileId,
        ));
      }
      worklist.applyResolutions(resolutions);
      setProfileUnavailable(false);
      setSelectedProfileId(profileId);
    } catch (error) {
      setRequestError(
        error instanceof Error
          ? error.message
          : "Encoding Profile resolution failed",
      );
    } finally {
      setIsSaving(false);
    }
  }

  return (
    <EncodeJobsView
      state={state}
      checkedSelections={worklist.checkedSelections}
      worklistRows={worklist.rows}
      queueSummary={worklist.summary}
      profileUnavailable={profileUnavailable}
      selectedProfileId={selectedProfileId}
      isSaving={isSaving}
      requestError={requestError}
      onToggleSelection={worklist.toggle}
      onAddSelected={worklist.addChecked}
      onWorklistPath={worklist.setPath}
      onRemoveWorklistRow={worklist.remove}
      onClearWorklist={worklist.clear}
      onQueueWorklist={worklist.queue}
      onRetry={() => void load()}
      onHistoryGroup={(group) => {
        setHistoryGroup(group);
      }}
      onSearch={(query) => {
        setSelectionViews((current) => ({
          ...current,
          [historyGroup]: { query: query.trim(), selectionOffset: 0 },
        }));
      }}
      onProfileChange={(profileId) => void changeProfile(profileId)}
      onSelectionPage={(selectionOffset) => {
        setSelectionViews((current) => ({
          ...current,
          [historyGroup]: {
            ...current[historyGroup],
            selectionOffset,
          },
        }));
      }}
      onProfilePage={(offset) => {
        setSelectedProfileId("");
        setProfileOffset(offset);
      }}
    />
  );
}
