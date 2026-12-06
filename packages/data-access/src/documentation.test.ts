import { readFileSync } from "node:fs";

import { expect, it } from "vitest";

it("documents the replacement workflows and retained archive history in the root README", () => {
  const readme = readFileSync(new URL("../../../README.md", import.meta.url), "utf8").replace(/\s+/g, " ");

  expect(readme).toContain("Open **Disc Catalogs** to browse Cataloging work.");
  expect(readme).toContain("Open **Archive Reviews** to browse saved sources");
  expect(readme).toContain("Use Archive Review history with the original archive, selection, decision, or job ID to find committed outcomes.");
  expect(readme).toContain("(packages/data-access/README.md)");
});

it("documents Disc Selection history and unsafe legacy quarantine in the data-access README", () => {
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8").replace(/\s+/g, " ");

  expect(readme).toMatch(
    /\*\*Ordinary job-free update\.\*\*[\s\S]{0,600}in place[\s\S]{0,600}(?:omitted|unchanged)[\s\S]{0,600}label: null[\s\S]{0,600}(?:affected Original Disc Archive|reopens only)/i,
  );
  expect(readme).toMatch(
    /\*\*Ordinary retry identity\.\*\*[\s\S]{0,500}cannot be repaired or removed[\s\S]{0,500}same logical Encode Job/i,
  );
  expect(readme).toMatch(
    /\*\*Job-backed correction supersession\.\*\*[\s\S]{0,700}new active Disc Selection[\s\S]{0,700}original selection[\s\S]{0,700}cancellation/i,
  );
  expect(readme).toMatch(
    /\*\*Unsafe legacy quarantine\.\*\*[\s\S]{0,700}deactivates[\s\S]{0,700}rather than deleting[\s\S]{0,700}remain as history/i,
  );
  expect(readme).toMatch(
    /\*\*Retained completed provenance\.\*\*[\s\S]{0,500}remain terminal[\s\S]{0,500}continue to reserve their output paths/i,
  );
  expect(readme).toMatch(
    /\*\*Released failed-job reservations\.\*\*[\s\S]{0,500}permanently ineligible[\s\S]{0,500}output-path reservations are released/i,
  );
});
