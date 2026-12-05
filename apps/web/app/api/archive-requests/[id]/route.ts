import { createApplicationOperations } from "@rip-dvd/application";
import { loadConfig } from "@rip-dvd/config";
import type { DataAccess } from "@rip-dvd/data-access";

import { getDataAccess } from "../../../../lib/data-access";
import {
  recoveryMutationResponse,
  reviewedMutationInput,
  runTrustedMutationRoute,
} from "../../../../lib/server/trusted-mutation-route";

export async function createArchiveRequestCancellationRoute(
  request: Request,
  id: string,
  getAccess: () => DataAccess = getDataAccess,
  getTrustedOrigin: () => string = () => loadConfig().webTrustedOrigin,
): Promise<Response> {
  return runTrustedMutationRoute(
    request,
    {
      getTrustedOrigin,
      method: "DELETE",
      notFoundError: "Archive Request not found",
      unavailableError: "Archive Request cancellation is unavailable",
    },
    async () => {
      const input = await reviewedMutationInput(request);
      if (input instanceof Response) return input;
      return recoveryMutationResponse(() =>
        createApplicationOperations(getAccess()).cancelArchiveRequest({ ...input, archiveRequestId: id }));
    },
  );
}

export async function DELETE(
  request: Request,
  context: { params: Promise<{ id: string }> },
): Promise<Response> {
  return createArchiveRequestCancellationRoute(
    request,
    (await context.params).id,
  );
}
