import {
  MutationKeyConflictError, RecordNotFoundError, ReleaseError, type DataAccess, type DiscRecordId, type ReleaseId,
} from "@rip-dvd/data-access";

import { validId } from "./disc-intake-pagination.js";
import { InvalidMutationKeyError, parseMutationKey } from "./mutation-key.js";

export const RELEASE_UNAVAILABLE = "Release information is unavailable.";

class InvalidReleaseInputError extends Error {}

function requiredId(value: unknown, name: string) {
  if (typeof value !== "string" || !validId(value)) {
    throw new InvalidReleaseInputError(`Provide a valid ${name} ID.`);
  }
  return value;
}

function text(value: unknown, name: string, maxLength: number): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || value.trim().length > maxLength || /[\u0000\p{Surrogate}]/u.test(value)) {
    throw new InvalidReleaseInputError(`${name} must be valid Unicode text of at most ${maxLength} characters.`);
  }
  return value.trim() || null;
}

function parametersFor(parameters: URLSearchParams, fields: string[]) {
  const names = ["limit", "cursor", "discRecordId", ...fields];
  if ([...parameters.keys()].some((name) => !names.includes(name) || parameters.getAll(name).length > 1)) {
    throw new InvalidReleaseInputError("Provide valid Release fields once each.");
  }
  const requestedLimit = parameters.get("limit") ?? "20";
  const limit = Number(requestedLimit);
  const cursor = parameters.get("cursor") ?? undefined;
  if (!/^\d+$/.test(requestedLimit) || limit < 1 || limit > 100 ||
    (cursor !== undefined && !/^[A-Za-z0-9_-]{1,8192}$/.test(cursor))) {
    throw new InvalidReleaseInputError("Provide a limit from 1 to 100 and a valid page cursor.");
  }
  const record = parameters.get("discRecordId");
  const discRecordId = record === null ? undefined : requiredId(record, "Disc Record") as DiscRecordId;
  return { limit, cursor, discRecordId };
}

function writeFields(input: unknown, names: string[]) {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new InvalidReleaseInputError("Provide a Release write as a JSON object.");
  }
  const fields = input as Record<string, unknown>;
  if (Object.keys(fields).some((key) => !["mutationKey", ...names].includes(key))) {
    throw new InvalidReleaseInputError("The Release write has an unexpected field.");
  }
  return fields;
}

function membershipFields(fields: Record<string, unknown>) {
  return {
    mutationKey: parseMutationKey(fields.mutationKey),
    discNumber: text(fields.discNumber, "Printed disc number", 40),
    role: text(fields.role, "Disc role", 80),
  };
}

function membershipRevision(value: unknown) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new InvalidReleaseInputError("Provide the reviewed membership revision.");
  }
  return value;
}

export function createReleaseOperations(access: DataAccess) {
  return {
    searchReleases(parameters: URLSearchParams) {
      const options = parametersFor(parameters, ["query", "exact"]);
      const query = text(parameters.get("query"), "Package label", 200) ?? "";
      const exact = parameters.get("exact");
      if ((exact !== null && exact !== "true") || (!query && !options.discRecordId) ||
        (exact === "true" && (!query || options.discRecordId))) {
        throw new InvalidReleaseInputError("Search by package label or linked Disc Record. Exact review requires a package label.");
      }
      return access.releases.search({ ...options, query, exact: exact === "true" });
    },
    showRelease(id: string | undefined, parameters: URLSearchParams) {
      return access.releases.show(requiredId(id, "Release") as ReleaseId, parametersFor(parameters, []));
    },
    createRelease(input: unknown) {
      const fields = writeFields(input, ["discRecordId", "label", "details", "expectedDuplicateToken", "discNumber", "role"]);
      const membership = membershipFields(fields);
      const label = text(fields.label, "Package label", 200);
      const token = fields.expectedDuplicateToken;
      if (!label || typeof token !== "string" || !/^[a-f0-9]{64}$/.test(token)) {
        throw new InvalidReleaseInputError("Enter a package label and provide its reviewed duplicate token.");
      }
      return access.releases.create({
        ...membership, discRecordId: requiredId(fields.discRecordId, "Disc Record") as DiscRecordId,
        label, details: text(fields.details, "Packaging details", 500), expectedDuplicateToken: token,
      });
    },
    putReleaseMembership(id: string | undefined, input: unknown) {
      const fields = writeFields(input, ["discRecordId", "expectedMembershipRevision", "discNumber", "role"]);
      const membership = membershipFields(fields);
      return access.releases.putMembership(requiredId(id, "Release") as ReleaseId, {
        ...membership, discRecordId: requiredId(fields.discRecordId, "Disc Record") as DiscRecordId,
        expectedMembershipRevision: fields.expectedMembershipRevision === null ? null : membershipRevision(fields.expectedMembershipRevision),
      });
    },
    removeReleaseMembership(id: string | undefined, input: unknown) {
      const fields = writeFields(input, ["discRecordId", "expectedMembershipRevision", "expectedLastMember", "emptyRelease"]);
      const releaseId = requiredId(id, "Release") as ReleaseId;
      const removal = {
        mutationKey: parseMutationKey(fields.mutationKey),
        discRecordId: requiredId(fields.discRecordId, "Disc Record") as DiscRecordId,
        expectedMembershipRevision: membershipRevision(fields.expectedMembershipRevision),
      };
      const { expectedLastMember, emptyRelease } = fields;
      if (expectedLastMember === false && emptyRelease === undefined) {
        return access.releases.removeMembership(releaseId, { ...removal, expectedLastMember });
      }
      if (expectedLastMember === true && (emptyRelease === "keep" || emptyRelease === "delete")) {
        return access.releases.removeMembership(releaseId, { ...removal, expectedLastMember, emptyRelease });
      }
      throw new InvalidReleaseInputError("Confirm whether this is the last member and choose keep or delete when it is.");
    },
  };
}

export function describeReleaseError(error: unknown) {
  if (error instanceof ReleaseError) return { code: error.code, message: error.message, ...error.details };
  if (error instanceof InvalidReleaseInputError) return { code: "INVALID_ARGUMENTS", message: error.message };
  if (error instanceof InvalidMutationKeyError) return { code: "INVALID_MUTATION_KEY", message: error.message };
  if (error instanceof MutationKeyConflictError) return { code: "MUTATION_KEY_CONFLICT", message: error.message };
  if (error instanceof RecordNotFoundError) return { code: "NOT_FOUND", message: "The Release or Disc Record was not found." };
  return null;
}
