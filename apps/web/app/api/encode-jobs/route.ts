import { loadConfig } from "@rip-dvd/config";
import {
  parseEncodeEnqueueInput,
  createApplicationOperations,
  InvalidEncodeJobInputError,
  EncodeBindingRejectedError,
  parseEncodeBindingPairs,
  InvalidEncodeSourceDecisionError,
  InvalidMutationKeyError,
  serializeJob,
} from "@rip-dvd/application";
import {
  DomainInvariantError,
  EncodeWorkConflictError,
  DvdRecoveryEvidenceEncodingUnavailableError,
  InvalidStatusTransitionError,
  MutationKeyConflictError,
  RecordNotFoundError,
  StaleEncodeRequeuePreviewError,
  validateEncodeQueueSearchQuery,
  type DataAccess,
  type EncodeQueueHistoryGroup,
  type EncodingProfileId,
} from "@rip-dvd/data-access";

import { getDataAccess } from "../../../lib/data-access";
import {
  trustedMutationRequestProblem,
} from "../../../lib/server/trusted-mutation-request";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

interface EncodeJobsRuntimeConfig {
  mediaLibraryPath: string;
  webTrustedOrigin: string;
  originalsLibraryPath?: string;
}

const queueFilters = ["historyGroup", "query", "selectionOffset", "profileOffset"];
const queueFields = [
  ...queueFilters, "encodingProfileId",
  "resolveBindingId", "resolveCompletedRevisionId",
];
const bindingFields = ["bindingId", "completedRevisionId"];
const schedulingFields = ["mutationKey", ...bindingFields, "outputPath", "priority", "expectedSourceDecision"];

function response(body: unknown, status = 200): Response {
  return Response.json(body, {
    status,
    headers: { "Cache-Control": "no-store" },
  });
}

function optionOffset(
  parameters: URLSearchParams,
  parameter: string,
): number | null {
  const values = parameters.getAll(parameter);
  if (values.length === 0) {
    return 0;
  }
  const value = values[0]!;
  if (
    values.length !== 1 ||
    !/^(0|[1-9]\d*)$/.test(value) ||
    value.length > 16
  ) {
    return null;
  }
  const offset = Number(value);
  return Number.isSafeInteger(offset) ? offset : null;
}

function encodeQueueHistoryGroup(
  parameters: URLSearchParams,
): EncodeQueueHistoryGroup | null {
  const values = parameters.getAll("historyGroup");
  if (values.length === 0) {
    return "not_encoded";
  }
  if (values.length !== 1) {
    return null;
  }
  const value = values[0];
  if (value === "not_encoded") {
    return value;
  }
  return value === "re_encode" ? value : null;
}

function encodeQueueSearchQuery(
  parameters: URLSearchParams,
): string | undefined | null {
  const values = parameters.getAll("query");
  if (values.length === 0) {
    return undefined;
  }
  if (values.length !== 1) {
    return null;
  }
  const validation = validateEncodeQueueSearchQuery(values[0]!);
  return validation.valid ? validation.query : null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function boundedString(value: unknown, maximum = 256): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= maximum ? trimmed : null;
}

export async function createEncodeJobsRoute(
  request: Request,
  getAccess: () => DataAccess = getDataAccess,
  getRuntimeConfig: () => EncodeJobsRuntimeConfig = loadConfig,
): Promise<Response> {
  if (
    request.method !== "GET" &&
    request.method !== "POST" &&
    request.method !== "PATCH"
  ) {
    return response({ error: "Method not allowed" }, 405);
  }
  try {
    if (request.method === "GET") {
      const parameters = new URL(request.url).searchParams;
      if ([...parameters.keys()].some((field) => !queueFields.includes(field))) {
        throw new InvalidEncodeJobInputError("Invalid Encoding options");
      }
      const bindingIds = parameters.getAll("resolveBindingId");
      const revisionIds = parameters.getAll("resolveCompletedRevisionId");
      const resolve = bindingIds.length > 0 || revisionIds.length > 0;
      if (resolve && queueFilters.some((field) => parameters.has(field))) {
        throw new InvalidEncodeJobInputError("Resolution cannot be combined with queue filters.");
      }
      const historyGroup = encodeQueueHistoryGroup(parameters);
      if (historyGroup === null) {
        return response({ error: "Invalid Encode Job history group" }, 400);
      }
      const query = encodeQueueSearchQuery(parameters);
      if (query === null) {
        return response({ error: "Invalid Disc Selection search query" }, 400);
      }
      const selectionOffset = optionOffset(parameters, "selectionOffset");
      if (selectionOffset === null) {
        return response({ error: "Invalid Disc Selection offset" }, 400);
      }
      const profileOffset = optionOffset(parameters, "profileOffset");
      if (profileOffset === null) {
        return response({ error: "Invalid Encoding Profile offset" }, 400);
      }
      const encodingProfileValues = parameters.getAll("encodingProfileId");
      const encodingProfileValue = encodingProfileValues[0];
      const encodingProfileId = encodingProfileValue === undefined
        ? undefined
        : boundedString(encodingProfileValue);
      if (
        encodingProfileValues.length > 1 ||
        (encodingProfileValue !== undefined && encodingProfileId === null)
      ) {
        throw new InvalidEncodeJobInputError("Invalid Encoding Profile.");
      }
      const pairs = resolve ? parseEncodeBindingPairs(bindingIds, revisionIds) : [];
      if (resolve && encodingProfileId === undefined) {
        throw new InvalidEncodeJobInputError("Encoding Profile is required.");
      }
      let config: EncodeJobsRuntimeConfig;
      try {
        config = getRuntimeConfig();
      } catch {
        return response({ error: "Encoding options are unavailable" }, 503);
      }
      const operations = createApplicationOperations(getAccess());
      if (resolve) {
        return response({
          schemaVersion: 1,
          resolvedBindings: await operations.resolveEncodeQueue({
            bindings: pairs,
            encodingProfileId: encodingProfileId as EncodingProfileId,
            mediaLibraryPath: config.mediaLibraryPath,
            originalsLibraryPath: config.originalsLibraryPath,
          }),
        });
      }
      return response(operations.encodeQueueOptions({
        selectionOffset, profileOffset, mediaLibraryPath: config.mediaLibraryPath,
        getOriginals: () => config.originalsLibraryPath ?? "",
        historyGroup, query, encodingProfileId: encodingProfileId as EncodingProfileId | undefined,
      }));
    }

    let config: EncodeJobsRuntimeConfig;
    try {
      config = getRuntimeConfig();
    } catch {
      return response({ error: "Encode Job queueing is unavailable" }, 503);
    }
    const problem = trustedMutationRequestProblem(
      request,
      config.webTrustedOrigin,
    );
    if (problem) {
      return problem;
    }
    const body = asRecord(await request.json().catch(() => null));
    if (request.method === "PATCH") {
      const encodeJobId = boundedString(body?.encodeJobId);
      const action = body?.action === undefined ? "requeue" : body.action;
      if (
        !body ||
        !encodeJobId ||
        (action !== "cancel" && action !== "requeue" &&
          action !== "preview_requeue")
      ) {
        throw new InvalidEncodeJobInputError();
      }
      const fields = ["action", "encodeJobId", ...(action === "requeue"
        ? [...schedulingFields, "expectedRevision", "acknowledgeReplacement"]
        : action === "cancel" ? ["mutationKey"] : bindingFields)];
      if (Object.keys(body).some((field) => !fields.includes(field))) {
        throw new InvalidEncodeJobInputError("Invalid Encode Job command");
      }
      const operations = createApplicationOperations(getAccess());
      if (action === "preview_requeue") {
        return response({
          preview: await operations.previewEncodeRequeue({
            encodeJobId,
            bindingId: body.bindingId,
            completedRevisionId: body.completedRevisionId,
            mediaLibraryPath: config.mediaLibraryPath,
            originalsLibraryPath: config.originalsLibraryPath,
          }),
        });
      }
      const job = action === "cancel"
        ? operations.cancelEncodeJob({
          encodeJobId,
          mutationKey: body.mutationKey,
        })
        : await operations.requeueEncodeJob({
          encodeJobId,
          bindingId: body.bindingId,
          completedRevisionId: body.completedRevisionId,
          outputPath: body.outputPath,
          priority: body.priority,
          mutationKey: body.mutationKey,
          expectedRevision: body.expectedRevision,
          acknowledgeReplacement: body.acknowledgeReplacement,
          expectedSourceDecision: body.expectedSourceDecision,
          originalsLibraryPath: config.originalsLibraryPath,
          mediaLibraryPath: config.mediaLibraryPath,
        });
      return response({ job: serializeJob(job) });
    }
    if (!body || Object.keys(body).some((field) => field !== "encodingProfileId" && !schedulingFields.includes(field))) {
      throw new InvalidEncodeJobInputError();
    }
    const { catalogBinding, ...input } = parseEncodeEnqueueInput({
      bindingId: body.bindingId,
      completedRevisionId: body.completedRevisionId,
      encodingProfileId: body.encodingProfileId,
      outputPath: body.outputPath,
      priority: body.priority,
      mutationKey: body.mutationKey,
      expectedSourceDecision: body.expectedSourceDecision,
    });
    const job = await createApplicationOperations(getAccess()).enqueueEncodeJob({
      ...catalogBinding, ...input,
      mediaLibraryPath: config.mediaLibraryPath,
      originalsLibraryPath: config.originalsLibraryPath,
    });
    return response({ job: serializeJob(job) });
  } catch (error) {
    if (error instanceof EncodeBindingRejectedError) return response({ error: {
      code: error.code, message: error.message, current: error.current,
      affectedIds: error.affectedIds, blockingReasons: error.blockingReasons,
    } }, 409);
    if (error instanceof InvalidEncodeSourceDecisionError) {
      return response({ error: { code: "INVALID_ARGUMENTS", message: "Invalid expected source decision." } }, 400);
    }
    if (error instanceof EncodeWorkConflictError) {
      return response({ error: {
        code: error.code,
        message: error.message,
        blockingReasons: error.blockingReasons,
        current: error.current,
      } }, 409);
    }
    if (error instanceof DvdRecoveryEvidenceEncodingUnavailableError) {
      return response({ error: {
        code: error.code,
        message: error.message,
        blockingReasons: error.blockingReasons,
      } }, 409);
    }
    if (error instanceof InvalidEncodeJobInputError) {
      return response({ error: { code: "INVALID_ARGUMENTS", message: error.message } }, 400);
    }
    if (error instanceof InvalidMutationKeyError) {
      return response({ error: { code: "INVALID_MUTATION_KEY", message: error.message } }, 400);
    }
    if (error instanceof MutationKeyConflictError) {
      return response({ error: {
        code: "MUTATION_KEY_CONFLICT",
        message: error.message,
      } }, 409);
    }
    if (error instanceof RecordNotFoundError) {
      return response({ error: { code: "NOT_FOUND", message: error.message } }, 404);
    }
    if (error instanceof StaleEncodeRequeuePreviewError) {
      return response({ error: { code: error.code, message: error.message,
        current: error.current, affectedIds: error.affectedIds } }, 409);
    }
    if (
      error instanceof DomainInvariantError ||
      error instanceof InvalidStatusTransitionError
    ) {
      return response({ error: { code: "ENCODE_JOB_REJECTED", message: error.message } }, 409);
    }
    return response({ error: "Encode Jobs are unavailable" }, 503);
  }
}

export function GET(request: Request): Promise<Response> {
  return createEncodeJobsRoute(request);
}

export function POST(request: Request): Promise<Response> {
  return createEncodeJobsRoute(request);
}

export function PATCH(request: Request): Promise<Response> {
  return createEncodeJobsRoute(request);
}
