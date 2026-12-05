import { createApplicationOperations, InvalidMutationKeyError, InvalidProfileInputError } from "@rip-dvd/application";
import { loadConfig } from "@rip-dvd/config";
import {
  DomainInvariantError, MutationKeyConflictError, RecordNotFoundError, StaleArchiveRecoveryAttemptError,
  StaleArchiveRecoveryCheckpointError,
} from "@rip-dvd/data-access";

import { getDataAccess } from "../../../../../lib/data-access";
import { trustedMutationRequestProblem } from "../../../../../lib/server/trusted-mutation-request";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

function response(body: unknown, status: number) {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

export async function createDvdRecoveryFinishRoute(
  request: Request,
  id: string,
  getAccess = getDataAccess,
  trustedOrigin = () => loadConfig().webTrustedOrigin,
) {
  try {
    const problem = trustedMutationRequestProblem(request, trustedOrigin());
    if (problem) {
      return response({ error: {
        code: problem.status === 415 ? "JSON_CONTENT_TYPE_REQUIRED" : "CROSS_ORIGIN_MUTATION_REJECTED",
        message: problem.status === 415 ? "JSON content type required." : "Cross-origin mutation rejected.",
      } }, problem.status);
    }
    const body = await request.json().catch(() => null);
    return response(createApplicationOperations(getAccess()).finishDvdRecovery({
      mutationKey: body?.mutationKey, archiveRecoveryId: id,
      attemptId: body?.attemptId, checkpointDigest: body?.checkpointDigest,
    }), 202);
  } catch (error) {
    if (error instanceof StaleArchiveRecoveryAttemptError || error instanceof StaleArchiveRecoveryCheckpointError) {
      return response({ error: {
        code: error.code, message: error.message, currentIdentities: error.currentIdentities,
      } }, 409);
    }
    const failure = error instanceof InvalidMutationKeyError ? ["INVALID_MUTATION_KEY", 400] as const
      : error instanceof InvalidProfileInputError || error instanceof RangeError ? ["INVALID_ARGUMENTS", 400] as const
      : error instanceof RecordNotFoundError ? ["NOT_FOUND", 404] as const
      : error instanceof MutationKeyConflictError ? ["MUTATION_KEY_CONFLICT", 409] as const
      : error instanceof DomainInvariantError ? ["RECOVERY_FINISH_REJECTED", 409] as const
      : null;
    if (failure && error instanceof Error) {
      return response({ error: { code: failure[0], message: error.message } }, failure[1]);
    }
    return response({ error: {
      code: "RECOVERY_FINISH_UNAVAILABLE", message: "Archive Recovery Finish is unavailable.",
    } }, 503);
  }
}

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  return createDvdRecoveryFinishRoute(request, (await context.params).id);
}
