// Runs inside the Archive Worker image. The helper inherits the real
// Archive Image Ownership lock and descriptors for synthetic library files.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { closeSync, openSync } from "node:fs";

import { defaultArchiveImageOwnership as ownership } from "./packages/worker-runtime/dist/index.js";

const [mode, archiveId] = process.argv.slice(1);
const request = {
  archiveId,
  imagePath: "/media/originals/synthetic-feature.iso",
  originalsLibraryPath: "/media/originals",
};

if (mode === "inspect") {
  console.log(JSON.stringify(ownership.inspect(request)));
} else {
  assert.equal(mode, "hold");
  await ownership.withInitialPublicationWriter({
    ...request,
    signal: new AbortController().signal,
    async task({ descriptor }) {
      const source = openSync(request.imagePath, "r");
      try {
        const output = openSync("/media/movies/synthetic-published.mkv", "r+");
        try {
          const helper = spawn("sleep", ["120"], { stdio: ["ignore", "ignore", "ignore", descriptor, source, output] });
          process.once("SIGTERM", () => helper.kill("SIGTERM"));
          await once(helper, "spawn");
          console.log("Synthetic source and file helper ready");
          const [, signal] = await once(helper, "close");
          assert.equal(signal, "SIGTERM");
        } finally {
          closeSync(output);
        }
      } finally {
        closeSync(source);
      }
    },
  });
}
