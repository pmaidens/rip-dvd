import { join } from "node:path";
import type { EncodeJob } from "@rip-dvd/data-access";

import { seedArchivePlayback } from "./archive-playback.test-support.js";
import type { createOperatorWorkflowFixture } from "./operator-workflow.test-support.js";

export async function seedLegacySourceCorrection(cli: ReturnType<typeof createOperatorWorkflowFixture>, profileCount = 1, keepPredecessorsRunning = false) {
  const { access, movie, saveArchive } = seedArchivePlayback(cli);
  try {
    const archive = await saveArchive();
    const original = access.catalog.createDiscSelection({
      originalDiscArchiveId: archive.id, mediaItemId: movie.movie.id,
      sourceIdentity: { kind: "dvd_title", titleNumber: 2 },
    });
    const revision = () => access.catalog.listOriginalDiscArchives({ ids: [archive.id] })[0]!.updatedAt;
    access.catalog.completeCatalogReview(archive.id, revision(), "reviewed_with_selections");
    const predecessors: EncodeJob[] = [];
    for (let index = 0; index < profileCount; index++) {
      const profile = access.encodingProfiles.create({
        key: `synthetic-source-review-${index}`, displayName: `Synthetic DVD ${index + 1}`,
        mediaDomain: "dvd_video", settings: { preset: "Fast 480p30" },
      });
      access.encodeJobs.enqueue({ discSelectionId: original.id, encodingProfileId: profile.id,
        outputPath: join(cli.mediaLibraryPath, `synthetic-output-${index}.mkv`) });
      const claim = access.encodeJobs.claimNext("synthetic-source-review")!;
      predecessors.push(keepPredecessorsRunning ? claim : access.encodeJobs.complete(claim));
    }
    const corrected = access.catalog.correctDiscSelection(original.id, {
      originalDiscArchiveId: archive.id, catalogRevision: revision(), mediaItemId: movie.movie.id,
      sourceIdentity: { kind: "dvd_title", titleNumber: 1 }, reason: "Correct the synthetic feature title.",
    }).discSelection;
    const completed = movie.complete("complete", "synthetic-source-review-catalog").completed!;
    const { expected, items: [binding] } = access.archivePlayback.read(archive.id);
    const replacementFor = (index: number) => {
      const job = predecessors[index]!;
      return { predecessorEncodeJobId: job.id, bindingId: binding!.id,
        encodingProfileId: job.encodingProfileId, outputPath: job.outputPath, priority: 17 };
    };
    return { access, archive, movie, predecessors, corrected, completed, expected, binding: binding!, replacementFor };
  } catch (error) {
    access.close();
    throw error;
  }
}
