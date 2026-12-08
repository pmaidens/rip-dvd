import { parentPort, workerData } from "node:worker_threads";
import { claimNextEncodeJob } from "../../../packages/application/dist/index.js";
import { createDataAccess } from "../../../packages/data-access/dist/index.js";
import { createDataAccessInternal } from "../../../packages/data-access/dist/internal/create-data-access.js";
import { createLegacySidecarImportAccess } from "../../../packages/data-access/dist/internal/legacy-sidecar-migration.js";
import { runCommand } from "../dist/command.js";

const { role, order, barrier, input, targetJobId, ...config } = workerData;
const access = createDataAccessInternal(config, { createAccess: createLegacySidecarImportAccess },
  { allowDvdRecoveryEvidenceEncodingForExclusionTest: true });
const gate = new Int32Array(barrier);
const hold = () => {
  parentPort.postMessage({ type: "held" });
  if (Atomics.wait(gate, 0, 0, 10_000) === "timed-out") throw new Error("Claim concurrency barrier timed out");
};
try {
  if (role === "resume") {
    parentPort.postMessage({ type: "attempt" });
    try { access.archiveRecoveryWork.requestResume(input); parentPort.postMessage({ type: "result", value: { outcome: "resumed" } }); }
    catch (error) { parentPort.postMessage({ type: "result", value: { outcome: "rejected", code: error.code ?? error.name } }); }
  } else if (role === "withdraw") {
    parentPort.postMessage({ type: "attempt" });
    const withdrawn = access.catalog.withdrawDvdTitleDamageAcceptance(input);
    parentPort.postMessage({ type: "result", value: { outcome: withdrawn.decision } });
  } else if (role === "withdraw-saved-rescue") {
    parentPort.postMessage({ type: "attempt" });
    let stdout = "";
    const exitCode = await runCommand(["archive-review", "commit", input.id, "--key", input.key, "--stdin"], {
      openAccess: () => createDataAccess(config),
      originalsLibraryPath: () => config.originalsLibraryPath,
      mediaLibraryPath: () => config.mediaLibraryPath,
      readStdin: () => JSON.stringify(input.body),
      stdout: (text) => { stdout += text; },
      stderr: () => {},
    });
    const result = JSON.parse(stdout);
    parentPort.postMessage({ type: "result", value: {
      outcome: exitCode === 0 ? result.decision.decision : "rejected",
      code: result.error?.code,
    } });
  } else {
    const claimNext = access.encodeJobs.claimNext;
    access.encodeJobs.claimNext = (id, options) => {
      if (options === undefined || (targetJobId !== undefined && options.jobId !== targetJobId)) return claimNext(id, options);
      if (order === "withdraw-first") hold();
      return claimNext(id, { ...options, snapshotSource(job) {
        const source = options.snapshotSource(job);
        if (order === "claim-first") hold();
        return source;
      } });
    };
    const claim = await claimNextEncodeJob(access, "synthetic-racing-worker", config.originalsLibraryPath);
    parentPort.postMessage({ type: "result", value: {
      outcome: claim === null ? "unclaimed" : "running", claimToken: claim?.claimToken, jobId: claim?.id,
    } });
  }
} catch (error) {
  parentPort.postMessage({ type: "result", value: { outcome: "error", code: error.code ?? error.message } });
} finally { access.close(); }
