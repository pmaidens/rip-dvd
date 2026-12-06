import { expect, it } from "vitest";

import { inspectSyntheticDvd } from "./disc-record.test-support.js";
import { createOperatorWorkflowFixture } from "./operator-workflow.test-support.js";

it("finds, creates and explicitly links Releases on durable Disc Records", async () => {
  const fixture = createOperatorWorkflowFixture();
  const access = fixture.openAccess();
  const discs = ["One", "Three", "Unlinked"].map((suffix) => inspectSyntheticDvd(access, {
    driveName: suffix, volumeLabel: `Synthetic Harbour ${suffix}`,
  }));
  for (const { drive } of discs) access.discInspections.clearCurrent({ opticalDriveId: drive.id });
  access.close();
  const firstId = discs[0]!.inspection.discRecordId!;
  const thirdId = discs[1]!.inspection.discRecordId!;
  const unlinkedId = discs[2]!.inspection.discRecordId!;
  const run = (...args: string[]) => fixture.run(["release", ...args]);
  const search = (...flags: string[]) => run("search", "--query", "Lantern Harbour", ...flags);
  const review = async () => {
    const response = await search("--exact", "true");
    expect(response.exitCode).toBe(0);
    return response.result as { duplicateReview: string; items: { id: string; details: string | null }[] };
  };
  const write = (verb: "create" | "put-membership", id: string, key: string, input: object) =>
    run(verb, id, "--key", key, "--json", JSON.stringify(input));
  const create = (key: string, input: object) => write("create", firstId, key, { label: "Lantern Harbour", ...input });
  const savedRelease = (result: unknown) => (result as { release: { id: string } }).release.id;
  const expectCode = (response: Awaited<ReturnType<typeof run>>, code: string) => {
    expect(response).toMatchObject({ exitCode: 2, result: { error: { code } } });
  };

  try {
    const blank = await review();
    expect(blank.items).toEqual([]);
    const request = { expectedDuplicateToken: blank.duplicateReview, details: "Blue sleeve", discNumber: "1", role: "Episodes" };
    expectCode(await create("synthetic-package-one", { ...request, details: "\ud800" }), "INVALID_ARGUMENTS");
    expect((await review()).items).toEqual([]);

    const first = await create("synthetic-package-one", request);
    expect(first).toMatchObject({ exitCode: 0, result: {
      release: { label: "Lantern Harbour", details: "Blue sleeve", membershipCount: 1 },
      membership: { discRecordId: firstId, discNumber: "1", role: "Episodes", revision: 1 },
    } });
    const id = savedRelease(first.result);
    expectCode(await create("synthetic-unreviewed", { ...request, details: "Slipcase" }), "RELEASE_DUPLICATES_CHANGED");

    const compared = await review();
    expect(compared.items).toEqual([expect.objectContaining({ id, details: "Blue sleeve" })]);
    expectCode(await create("synthetic-same-details", { expectedDuplicateToken: compared.duplicateReview, details: "blue  sleeve" }),
      "RELEASE_DETAILS_REQUIRED");
    expectCode(await create("synthetic-no-details", { expectedDuplicateToken: compared.duplicateReview }), "RELEASE_DETAILS_REQUIRED");

    expect(await run("show", id, "--disc-record-id", unlinkedId)).toMatchObject({
      exitCode: 0, result: { currentMembership: null, memberships: [{ discRecordId: firstId, discNumber: "1" }] },
    });
    const link = { discRecordId: thirdId, expectedMembershipRevision: null, discNumber: "3" };
    const linked = await write("put-membership", id, "synthetic-link-three", link);
    expect(linked).toMatchObject({ exitCode: 0, result: {
      release: { membershipCount: 2 }, membership: { discRecordId: thirdId, discNumber: "3", role: null },
    } });
    expect(await create("synthetic-reviewed-before-link", { details: "Slipcase", expectedDuplicateToken: compared.duplicateReview }))
      .toMatchObject({ exitCode: 2, result: { error: { code: "RELEASE_DUPLICATES_CHANGED",
        current: { label: "Lantern Harbour", firstMatch: { id, details: "Blue sleeve", membershipCount: 2 } },
      } } });
    expectCode(await write("put-membership", id, "synthetic-link-stale", link), "RELEASE_MEMBERSHIP_CHANGED");
    expectCode(await write("put-membership", id, "synthetic-link-three", { ...link, discNumber: "2" }), "MUTATION_KEY_CONFLICT");
    expect(await write("put-membership", id, "synthetic-link-three", link)).toEqual(linked);
    expect(await create("synthetic-package-one", request)).toEqual(first);

    const page = await run("show", id, "--limit", "1", "--disc-record-id", thirdId);
    const { nextCursor } = page.result as { nextCursor: string };
    expect(page).toMatchObject({ exitCode: 0, result: { currentMembership: { discNumber: "3" }, memberships: [expect.any(Object)] } });
    expect(typeof nextCursor).toBe("string");
    const next = await run("show", id, "--limit", "1", "--cursor", nextCursor, "--disc-record-id", thirdId);
    expect((next.result as { memberships: unknown[] }).memberships.concat(
      (page.result as { memberships: unknown[] }).memberships,
    )).toEqual(expect.arrayContaining([
      expect.objectContaining({ discRecordId: firstId, observedLabel: "Synthetic Harbour One", discNumber: "1" }),
      expect.objectContaining({ discRecordId: thirdId, observedLabel: "Synthetic Harbour Three", discNumber: "3" }),
    ]));

    const refreshed = await review();
    const second = await create("synthetic-package-two", {
      label: "lantern  HARBOUR", details: "Slipcase", expectedDuplicateToken: refreshed.duplicateReview, discNumber: "Bonus A",
    });
    expect(second).toMatchObject({ exitCode: 0, result: { membership: { discRecordId: firstId, discNumber: "Bonus A" } } });
    const secondId = savedRelease(second.result);
    expect(secondId).not.toBe(id);
    expectCode(await run("show", secondId, "--cursor", nextCursor, "--disc-record-id", thirdId), "STALE_CURSOR");
    expect(await run("search", "--disc-record-id", firstId)).toMatchObject({ exitCode: 0, result: {
      items: expect.arrayContaining([expect.objectContaining({ id }), expect.objectContaining({ id: secondId })]),
    } });
    expect(await run("search", "--disc-record-id", unlinkedId)).toMatchObject({ exitCode: 0, result: { items: [] } });

    const firstMatch = await search("--limit", "1");
    const more = (firstMatch.result as { nextCursor: string }).nextCursor;
    expect(typeof more).toBe("string");
    expect((await search("--cursor", more)).result).toMatchObject({ items: [expect.objectContaining({ label: expect.any(String) })] });
    // This valid label expands under NFKC. Its page cursor must still fit the public input limit.
    const longLabel = "ﷺ".repeat(200);
    const longSearch = (...flags: string[]) => run("search", "--exact", "true", "--query", longLabel, ...flags);
    for (const details of ["Box", "Sleeve"]) {
      const current = (await longSearch()).result as { duplicateReview: string };
      expect(await create(`synthetic-long-label-${details}`, {
        label: longLabel, details, expectedDuplicateToken: current.duplicateReview,
      })).toMatchObject({ exitCode: 0 });
    }
    const longPage = (await longSearch("--limit", "1")).result as { nextCursor: string };
    expect(typeof longPage.nextCursor).toBe("string");
    expect(await longSearch("--cursor", longPage.nextCursor)).toMatchObject({
      exitCode: 0, result: { items: [expect.objectContaining({ label: longLabel })] },
    });

    const newLabel = await run("search", "--exact", "true", "--query", "Synthetic orphan package");
    expectCode(await write("create", "unknown-disc", "synthetic-unknown-disc", {
      label: "Synthetic orphan package",
      expectedDuplicateToken: (newLabel.result as { duplicateReview: string }).duplicateReview,
    }), "NOT_FOUND");
    expect(await run("search", "--query", "Synthetic orphan package")).toMatchObject({ exitCode: 0, result: { items: [] } });
  } finally {
    fixture.dispose();
  }
});
