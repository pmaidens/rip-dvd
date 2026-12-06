import { createHash } from "node:crypto";

import type { EncodeJob } from "./types.js";

export function encodeRequeueRevision(job: Pick<EncodeJob,
  "id" | "requeueGeneration" | "updatedAt" | "status" | "outputPath" |
  "replaceExistingOutput" | "replacementOutputIdentity"
>): string {
  // A retry can return to the same status within one clock tick.
  return createHash("sha256").update(JSON.stringify([
    job.id, job.requeueGeneration ?? 0, job.updatedAt, job.status,
    job.outputPath, job.replaceExistingOutput, job.replacementOutputIdentity,
  ])).digest("hex");
}
