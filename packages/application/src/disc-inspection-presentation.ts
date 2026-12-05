import type { DiscInspectionPhase, DiscInspectionReasonCode } from "@rip-dvd/data-access";

interface DiscInspectionFailurePresentation {
  explanation: string;
  suggestedAction: string;
  retryability: "appropriate" | "after_action" | "not_appropriate";
}

export const DISC_INSPECTION_FAILURE_PRESENTATIONS: Record<
  DiscInspectionReasonCode,
  DiscInspectionFailurePresentation
> = {
  no_medium: {
    explanation: "No disc was present when the Disc Inspection failed.",
    suggestedAction:
      "Insert the expected disc, wait for the Optical Drive to become ready, then retry the Disc Inspection.",
    retryability: "after_action",
  },
  media_changed: {
    explanation:
      "The inserted disc was removed or replaced during the Disc Inspection.",
    suggestedAction:
      "Keep one disc inserted for the full inspection, then retry the Disc Inspection.",
    retryability: "after_action",
  },
  drive_identity_changed: {
    explanation:
      "The Optical Drive identity changed during the Disc Inspection.",
    suggestedAction:
      "Restore the configured Optical Drive and its host connection, then retry the Disc Inspection.",
    retryability: "after_action",
  },
  drive_unavailable: {
    explanation:
      "The configured Optical Drive became unavailable during the Disc Inspection.",
    suggestedAction:
      "Check that the Optical Drive is connected, enabled, and available to the Archive Worker, then retry the Disc Inspection.",
    retryability: "after_action",
  },
  drive_not_ready: {
    explanation:
      "The Optical Drive did not become ready for the Disc Inspection.",
    suggestedAction:
      "Check that the disc is fully inserted and the Optical Drive has settled, then retry the Disc Inspection.",
    retryability: "after_action",
  },
  metadata_read_failed: {
    explanation:
      "The Archive Worker could not read the DVD metadata needed to identify the disc.",
    suggestedAction:
      "Retry the Disc Inspection once. If it fails again, inspect the disc and verify the DVD metadata tools on the Archive Worker host.",
    retryability: "appropriate",
  },
  invalid_metadata: {
    explanation:
      "The DVD metadata did not satisfy the Disc Inspection requirements.",
    suggestedAction:
      "Inspect the disc and verify the DVD metadata tools on the Archive Worker host before retrying the Disc Inspection.",
    retryability: "after_action",
  },
  content_size_failed: {
    explanation:
      "The Archive Worker could not determine the DVD content size during the Disc Inspection.",
    suggestedAction:
      "Check that the disc and Optical Drive are readable, then retry the Disc Inspection.",
    retryability: "after_action",
  },
  content_read_failed: {
    explanation:
      "The Archive Worker could not read the DVD content needed to identify the disc.",
    suggestedAction:
      "Retry the Disc Inspection once. If it fails again, inspect the disc and Optical Drive.",
    retryability: "appropriate",
  },
  invalid_content: {
    explanation:
      "The DVD content did not satisfy the Disc Inspection requirements.",
    suggestedAction:
      "Inspect the disc and verify the DVD tools on the Archive Worker host before retrying the Disc Inspection.",
    retryability: "after_action",
  },
  worker_interrupted: {
    explanation:
      "The Archive Worker stopped before the Disc Inspection attempt completed.",
    suggestedAction:
      "Confirm that the Archive Worker is running, then retry the Disc Inspection.",
    retryability: "appropriate",
  },
  operator_cancelled: {
    explanation: "An operator cancelled the Disc Inspection.",
    suggestedAction:
      "No retry is needed unless the inserted disc still needs to be identified.",
    retryability: "not_appropriate",
  },
  unknown: {
    explanation:
      "The Disc Inspection failed for an unclassified reason.",
    suggestedAction:
      "Retry the Disc Inspection once. If it fails again, include this report when asking for support.",
    retryability: "appropriate",
  },
};

export const DISC_INSPECTION_PHASE_LABELS: Record<DiscInspectionPhase, string> = {
  settling: "Settling",
  reading_metadata: "Reading metadata",
  hashing_content: "Hashing content",
  confirming_media: "Confirming media",
  retry_wait: "Retry wait",
};
