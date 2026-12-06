import type { DiscRecordId, ReleaseId } from "./types.js";

export type ReleaseSummary = {
  id: ReleaseId;
  label: string;
  details: string | null;
  membershipCount: number;
};

export type ReleaseMembership = {
  discRecordId: DiscRecordId;
  discNumber: string | null;
  role: string | null;
  revision: number;
};

export type KnownReleaseMembership = ReleaseMembership & {
  title: string | null;
  observedLabel: string | null;
};

export type DiscReleaseMembership = ReleaseMembership & {
  releaseId: ReleaseId;
  label: string;
  details: string | null;
};

export type ReleaseSearch = {
  schemaVersion: 1;
  items: ReleaseSummary[];
  duplicateReview: string | null;
  nextCursor: string | null;
};

export type ReleaseDetails = {
  schemaVersion: 1;
  release: ReleaseSummary;
  memberships: KnownReleaseMembership[];
  currentMembership: ReleaseMembership | null;
  nextCursor: string | null;
};

export type ReleaseSave = {
  schemaVersion: 1;
  release: ReleaseSummary;
  membership: ReleaseMembership;
};

export type ReleaseRemoval = {
  schemaVersion: 1;
  releaseId: ReleaseId;
  discRecordId: DiscRecordId;
  release: ReleaseSummary | null;
  membership: null;
};

type Page = { limit: number; cursor?: string };
type MembershipInput = Pick<ReleaseMembership, "discRecordId" | "discNumber" | "role"> & { mutationKey: string };

export interface ReleaseAccess {
  search(input: Page & { query: string; exact: boolean; discRecordId?: DiscRecordId }): ReleaseSearch;
  show(id: ReleaseId, input: Page & { discRecordId?: DiscRecordId }): ReleaseDetails;
  create(input: MembershipInput & { label: string; details: string | null; expectedDuplicateToken: string }): ReleaseSave;
  putMembership(id: ReleaseId, input: MembershipInput & { expectedMembershipRevision: number | null }): ReleaseSave;
  removeMembership(id: ReleaseId, input: Pick<MembershipInput, "discRecordId" | "mutationKey"> & {
    expectedMembershipRevision: number;
  } & ({ expectedLastMember: true; emptyRelease: "keep" | "delete" } |
    { expectedLastMember: false; emptyRelease?: never })): ReleaseRemoval;
}

export class ReleaseError extends Error {
  constructor(readonly code: "RELEASE_DUPLICATES_CHANGED" | "RELEASE_DETAILS_REQUIRED" | "RELEASE_MEMBERSHIP_CHANGED" | "STALE_CURSOR",
    message: string, readonly details?: { current: ReleaseMembership | null; isLastMember?: boolean } |
      { current: { label: string; firstMatch: ReleaseSummary | null } }) {
    super(message);
  }
}
