import type { ArchiveJob, ArchiveProgressPhase } from "@rip-dvd/data-access";

import { formatFailureDetail } from "./failure-detail.js";

interface ArchiveReadFailurePresentation {
  summary: string;
  explanation: string;
  suggestedAction: string;
  retryability: "appropriate" | "after_action";
}

export const READ_FAILURE_PRESENTATIONS: Record<
  NonNullable<ArchiveJob["readFailureCategory"]>,
  ArchiveReadFailurePresentation
> = {
  unknown: {
    summary:
      "The Optical Drive returned an unclassified read failure. Retry the Archive Request; if it fails again, inspect the disc and drive.",
    explanation: "The Optical Drive returned an unclassified read failure.",
    suggestedAction:
      "Retry the Archive Request once. If it fails again, inspect the disc and Optical Drive and include this report when asking for support.",
    retryability: "appropriate",
  },
  not_ready: {
    summary:
      "The Optical Drive was not ready to read the disc. Check that the disc is inserted and the drive is available, then retry the Archive Request.",
    explanation: "The Optical Drive was not ready to read the disc.",
    suggestedAction:
      "Check that the expected disc is inserted and the Optical Drive is available, then retry the Archive Request.",
    retryability: "after_action",
  },
  unit_attention: {
    summary:
      "The Optical Drive reported a media-state change. Confirm that the expected disc is still inserted, then retry the Archive Request.",
    explanation: "The Optical Drive reported a media-state change.",
    suggestedAction:
      "Confirm that the expected disc is still inserted, then retry the Archive Request.",
    retryability: "after_action",
  },
  hardware_error: {
    summary:
      "The Optical Drive reported a hardware fault. Retry the Archive Request; if it fails again with another disc, inspect or replace the Optical Drive.",
    explanation: "The Optical Drive reported a hardware fault.",
    suggestedAction:
      "Retry the Archive Request once. If another disc fails the same way, inspect or replace the Optical Drive.",
    retryability: "appropriate",
  },
  transport_error: {
    summary:
      "Communication with the Optical Drive failed. Check the drive connection and host passthrough, then retry the Archive Request.",
    explanation: "Communication with the Optical Drive failed.",
    suggestedAction:
      "Check the Optical Drive connection and host passthrough, then retry the Archive Request.",
    retryability: "after_action",
  },
  protection_error: {
    summary:
      "DVD copy protection or region access failed. Check DVD CSS support and the Optical Drive region, then retry the Archive Request.",
    explanation: "DVD copy protection or region access failed.",
    suggestedAction:
      "Correct DVD CSS support or the Optical Drive region, then retry the Archive Request.",
    retryability: "after_action",
  },
  out_of_range: {
    summary:
      "The Optical Drive reported a capacity or readable-boundary mismatch. Retry the Archive Request or manually choose another Optical Drive.",
    explanation:
      "The Optical Drive reported a capacity or readable-boundary mismatch.",
    suggestedAction:
      "Retry the Archive Request with another Optical Drive, or confirm the current drive reports the disc boundary consistently before retrying.",
    retryability: "after_action",
  },
};
const MISSING_READ_FAILURE_DETAIL =
  "The Archive Job failed with an unknown diagnostic because structured read evidence is unavailable.";

export function archiveJobFailure(job: ArchiveJob | undefined): string | null {
  if (job?.readFailureCategory) {
    return READ_FAILURE_PRESENTATIONS[job.readFailureCategory].summary;
  }
  if (job?.status === "failed" && job.failureDetailVersion === null) {
    return MISSING_READ_FAILURE_DETAIL;
  }
  return formatFailureDetail(job?.errorMessage ?? null);
}

export const ARCHIVE_PHASE_LABELS: Record<ArchiveProgressPhase, string> = {
  preparing: "Preparation",
  copying: "Copying",
  verifying: "Verification",
  finalizing: "Finalization",
};

export function archiveReadFailureEvidence(
  job: ArchiveJob,
): { label: string; value: string }[] {
  if (job.readFailureCategory === null) {
    return [];
  }
  const recorded = (value: number | string | null): string =>
    value === null ? "Not recorded" : String(value);
  return [
    {
      label: "Read stage",
      value: job.readFailureStage === "rescue_resume"
        ? "Rescue resume"
        : "Initial copy",
    },
    { label: "Failing LBA", value: recorded(job.readFailureLba) },
    {
      label: "Requested block count",
      value: recorded(job.readFailureRequestedBlockCount),
    },
    { label: "Retry ordinal", value: recorded(job.readFailureRetryCount) },
    { label: "SCSI status", value: recorded(job.readFailureScsiStatus) },
    { label: "Host status", value: recorded(job.readFailureHostStatus) },
    { label: "Driver status", value: recorded(job.readFailureDriverStatus) },
    { label: "Sense key", value: recorded(job.readFailureSenseKey) },
    { label: "ASC", value: recorded(job.readFailureAsc) },
    { label: "ASCQ", value: recorded(job.readFailureAscq) },
    {
      label: "Classifier version",
      value: job.readFailureClassifierVersion === "scsi-read-classifier-v1" ||
          job.readFailureClassifierVersion === "scsi-read-classifier-v2"
        ? job.readFailureClassifierVersion
        : "Unrecognized classifier version",
    },
  ];
}

export function describeArchiveJobFailure(job: ArchiveJob) {
  return job.readFailureCategory === null
    ? {
        explanation: archiveJobFailure(job) ??
          "The Archive Job failed without a recorded explanation.",
        suggestedAction:
          "Review the Archive Worker configuration and host state, then retry the Archive Request. If the failure repeats, include this report when asking for support.",
        retryability: "after_action" as const,
      }
    : READ_FAILURE_PRESENTATIONS[job.readFailureCategory];
}
