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

it("guards membership edits and last-member removal across independent CLI invocations", async () => {
  const fixture = createOperatorWorkflowFixture();
  const access = fixture.openAccess();
  const [disc, other] = ["Feature", "Bonus"].map((volumeLabel) => inspectSyntheticDvd(access, { volumeLabel, driveName: volumeLabel }));
  for (const { drive } of [disc!, other!]) access.discInspections.clearCurrent({ opticalDriveId: drive.id });
  access.close();

  const discRecordId = disc!.inspection.discRecordId!;
  const otherId = other!.inspection.discRecordId!;
  const run = (...args: string[]) => fixture.run(args);
  const release = (...args: string[]) => run("release", ...args);
  const write = (verb: string, id: string, key: string, body: object) =>
    release(verb, id, "--key", key, "--json", JSON.stringify(body));
  const create = async (label: string) => {
    const review = await release("search", "--query", label, "--exact", "true");
    const { duplicateReview } = review.result as { duplicateReview: string };
    const saved = await write("create", discRecordId, label.replaceAll(" ", "-"), {
      label, expectedDuplicateToken: duplicateReview, discNumber: "1",
    });
    expect(saved).toMatchObject({ exitCode: 0 });
    return (saved.result as { release: { id: string } }).release.id;
  };

  try {
    const id = await create("Synthetic Tern Edition");
    const edit = { discRecordId, expectedMembershipRevision: 1, discNumber: "2", role: "Feature" };
    const edited = await write("put-membership", id, "correct-number", edit);
    expect(edited).toMatchObject({ exitCode: 0, result: { membership: { discNumber: "2", role: "Feature", revision: 2 } } });
    expect(await write("put-membership", id, "stale-number", edit)).toMatchObject({
      exitCode: 2, result: { error: { code: "RELEASE_MEMBERSHIP_CHANGED", current: { revision: 2 } } },
    });

    const identification = (verb: string, ...args: string[]) => run("disc-identification", verb, discRecordId, ...args);
    const decision = { expectedDecisionRevision: 0, title: "The Tern Signal", kind: "movie", releaseId: id };
    const saveIdentity = () => identification("save", "--key", "identify-tern", "--json", JSON.stringify(decision));
    const identified = await saveIdentity();
    expect(identified).toMatchObject({ exitCode: 0, result: { releaseId: id } });
    expect(await run("artwork", "use-generic", discRecordId, "--key", "generic-tern-artwork", "--json",
      JSON.stringify({ expectedSubjectRevision: 1, expectedArtworkRevision: 0 }))).toMatchObject({
      exitCode: 0, result: { artworkRevision: 1, choice: { kind: "generic" } },
    });
    const secondId = await create("Synthetic Collector Package");
    expect(await identification("show")).toMatchObject({ exitCode: 0, result: {
      releaseId: id, releaseMemberships: expect.arrayContaining([
        expect.objectContaining({ releaseId: id, discNumber: "2", role: "Feature" }),
        expect.objectContaining({ releaseId: secondId, discNumber: "1" }),
      ]),
    } });

    const deletion = { discRecordId, expectedMembershipRevision: 2, expectedLastMember: true, emptyRelease: "delete" };
    const added = await write("put-membership", id, "link-bonus", {
      discRecordId: otherId, expectedMembershipRevision: null, discNumber: "2",
    });
    expect(added).toMatchObject({ exitCode: 0, result: { membership: { discNumber: "2" } } });
    expect(await write("remove-membership", id, "outdated-delete", deletion)).toMatchObject({
      exitCode: 2, result: { error: { code: "RELEASE_MEMBERSHIP_CHANGED", isLastMember: false } },
    });
    expect(await release("show", id)).toMatchObject({ exitCode: 0, result: { release: { membershipCount: 2 } } });

    const removal = { discRecordId, expectedMembershipRevision: 2, expectedLastMember: false };
    const removed = await write("remove-membership", id, "unlink-tern", removal);
    expect(removed).toMatchObject({ exitCode: 0, result: { release: { id, membershipCount: 1 }, membership: null } });
    expect(await identification("show")).toMatchObject({ exitCode: 0, result: {
      releaseId: null, subjectRevision: 1, identity: { title: "The Tern Signal" },
      releaseMemberships: [expect.objectContaining({ releaseId: secondId, discNumber: "1" })],
    } });
    expect(await run("artwork", "show", discRecordId)).toMatchObject({
      exitCode: 0, result: { subjectRevision: 1, artworkRevision: 1, choice: { kind: "generic" } },
    });
    expect(await saveIdentity()).toEqual(identified);
    const { revision } = (added.result as { membership: { revision: number } }).membership;
    const last = { discRecordId: otherId, expectedMembershipRevision: revision, expectedLastMember: true };
    expect(await write("remove-membership", id, "missing-choice", last)).toMatchObject({
      exitCode: 2, result: { error: { code: "INVALID_ARGUMENTS" } },
    });
    const kept = await write("remove-membership", id, "keep-tern-package", { ...last, emptyRelease: "keep" });
    expect(kept).toMatchObject({ exitCode: 0, result: { release: { id, membershipCount: 0 } } });
    expect(await release("search", "--query", "Synthetic Tern Edition")).toMatchObject({
      exitCode: 0, result: { items: [expect.objectContaining({ id, membershipCount: 0 })] },
    });

    const relinked = await write("put-membership", id, "link-tern-again", { discRecordId, expectedMembershipRevision: null });
    expect(relinked).toMatchObject({ exitCode: 0 });
    expect(await write("remove-membership", id, "aba-delete", deletion)).toMatchObject({
      exitCode: 2, result: { error: { code: "RELEASE_MEMBERSHIP_CHANGED", isLastMember: true } },
    });
    const reviewedDeletion = {
      ...deletion, expectedMembershipRevision: (relinked.result as { membership: { revision: number } }).membership.revision,
    };
    const deleted = await write("remove-membership", id, "delete-tern-package", reviewedDeletion);
    expect(deleted).toMatchObject({ exitCode: 0, result: { release: null, membership: null } });
    expect(await release("search", "--query", "Synthetic Tern Edition")).toMatchObject({
      exitCode: 0, result: { items: [] },
    });
    expect(await write("remove-membership", id, "delete-tern-package", reviewedDeletion)).toEqual(deleted);
    expect(await write("remove-membership", id, "delete-tern-package", { ...reviewedDeletion, emptyRelease: "keep" }))
      .toMatchObject({ exitCode: 2, result: { error: { code: "MUTATION_KEY_CONFLICT" } } });
    expect(await write("remove-membership", id, "unlink-tern", removal)).toEqual(removed);
    expect(await write("put-membership", id, "correct-number", edit)).toEqual(edited);
  } finally {
    fixture.dispose();
  }
});
