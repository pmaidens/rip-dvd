"use client";

import type { ArchiveReview, ArchiveReviewPreview } from "@rip-dvd/application";
import type { ArchivePlaybackPath, DvdTitleDamageDecision } from "@rip-dvd/data-access";
import { useLayoutEffect, useRef, useState } from "react";

import { createMutationKey } from "../lib/mutation-key";
import { DecisionRejection, postDecision } from "./archive-review-request";
import { CatalogReviewTitleDamageAssessmentEvidence } from "./catalog-review-title-damage";
import { words } from "./disc-intake-detail-evidence";
import styles from "./disc-intake-details.module.css";

type Preview = Extract<ArchiveReviewPreview, { action: "accept_title_damage" | "withdraw_title_damage" }>;
type Acceptance = Extract<Preview, { action: "accept_title_damage" }>;

export function playbackLabel(path: ArchivePlaybackPath) {
  const chapters = path.chapterStart === null ? "" : `, chapters ${path.chapterStart} to ${path.chapterEnd}`;
  return `Title ${path.titleNumber}${chapters}, angle ${path.effectiveAngle}`;
}

export function DamageDecisionPaths({ snapshot }: { snapshot: DvdTitleDamageDecision["snapshot"] }) {
  const paths = snapshot.archiveReview
    ? snapshot.archiveReview.bindings.flatMap(({ id, playback }) => playback?.titleIdentityId &&
        !snapshot.excludedTitleIdentityIds.includes(playback.titleIdentityId) ? [{ id, title: playbackLabel(playback) }] : [])
    : snapshot.reviewedContent.flatMap((content) => content.catalogMappings.map(({ discSelectionId, resolvedSourceIdentity, sourceIdentity }) => {
      const { displayTitleNumber, angleNumber, chapterStart, chapterEnd } = resolvedSourceIdentity;
      return { id: discSelectionId, title: playbackLabel({
        titleNumber: displayTitleNumber, effectiveAngle: angleNumber, titleIdentityId: content.titleIdentityId,
        chapterStart: sourceIdentity.kind === "dvd_chapters" ? chapterStart : null,
        chapterEnd: sourceIdentity.kind === "dvd_chapters" ? chapterEnd : null,
      }) };
    }));
  return <ul className={styles.evidenceItems}>{paths.map(({ id, title }) => <li key={id}>{title}</li>)}</ul>;
}

export function ArchiveReviewDamageDecision({ api, review, refresh, stale }: {
  api: string; review: ArchiveReview; refresh: () => void; stale: boolean;
}) {
  const evidence = review.binding.reviewEvidence.titleDamage;
  const acceptance = review.actions.find(({ action }) => action === "accept_title_damage");
  const withdrawal = review.actions.find(({ action }) => action === "withdraw_title_damage");
  const reasons = [...new Map([...(acceptance?.reasons ?? []), ...(evidence?.state === "accepted" ? withdrawal?.reasons ?? [] : [])]
    .map((reason) => [reason.code, reason])).values()];
  const [operator, setOperator] = useState("");
  const [excluded, setExcluded] = useState<string[]>([]);
  const [choices, setChoices] = useState<Acceptance["content"]>([]);
  const [mainFeatures, setMainFeatures] = useState<Acceptance["mainFeatureChoices"]>([]);
  const [resolvedMainFeatures, setResolvedMainFeatures] = useState<string[]>([]);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [acknowledged, setAcknowledged] = useState(false);
  const [feedback, setFeedback] = useState("");
  const [working, setWorking] = useState(false);
  const [pending, setPending] = useState<Record<string, unknown> | null>(null);
  const confirmation = useRef<HTMLHeadingElement>(null);
  const status = useRef<HTMLParagraphElement>(null);

  useLayoutEffect(() => {
    if (preview) confirmation.current?.focus();
  }, [preview]);

  useLayoutEffect(() => {
    if (feedback) status.current?.focus();
  }, [feedback]);

  async function inspect(acceptedDecisionId?: string) {
    setWorking(true);
    setPreview(null);
    setAcknowledged(false);
    setFeedback("");
    try {
      const input = { expected: review.expected, operator };
      const result = await postDecision<Preview>(`${api}/preview`, acceptedDecisionId
        ? { ...input, action: "withdraw_title_damage", acceptedDecisionId }
        : { ...input, action: "accept_title_damage", excludedTitleIdentityIds: excluded,
            mainFeatureResolutions: mainFeatures.filter(({ bindingId, titleIdentityId }) => resolvedMainFeatures.includes(bindingId) && !excluded.includes(titleIdentityId))
              .map(({ bindingId, titleIdentityId }) => ({ bindingId, titleIdentityId })) });
      if (result.action === "accept_title_damage") {
        setChoices(result.content);
        setMainFeatures(result.mainFeatureChoices);
      }
      setPreview(result);
    } catch (error) {
      setFeedback(error instanceof DecisionRejection ? error.message : "The decision preview is unavailable. Try again.");
      refresh();
    } finally {
      setWorking(false);
    }
  }

  async function commit(input: Record<string, unknown>) {
    setWorking(true);
    setPending(input);
    setFeedback("");
    try {
      await postDecision(`${api}/decisions`, input);
      setPending(null);
      setPreview(null);
      setFeedback(input.action === "withdraw_title_damage" ? "Damage acceptance withdrawn." : "Title Damage decision recorded.");
      refresh();
    } catch (error) {
      if (error instanceof DecisionRejection) {
        setPending(null);
        setPreview(null);
        setFeedback(error.message);
        refresh();
      } else setFeedback("The outcome is unconfirmed. Retry the same decision to check whether it was saved.");
    } finally {
      setWorking(false);
    }
  }

  return <section className={styles.panel} aria-labelledby="archive-title-damage-decision">
    <h2 id="archive-title-damage-decision">Title Damage Decision</h2>
    {evidence && <p>Decision status · {words(evidence.state)}</p>}
    {reasons.length > 0 && <ul className={styles.evidenceItems}>
      {reasons.map(({ code, message }) => <li key={code}>{message}</li>)}
    </ul>}
    <form onSubmit={(event) => { event.preventDefault(); void inspect(); }}>
      <fieldset disabled={working || stale || pending !== null} className={styles.damageInputs}>
        <legend>Review the decision</legend>
        <label>Operator <input required maxLength={128} value={operator} onChange={(event) => {
          setOperator(event.target.value);
          setPreview(null);
        }} /></label>
        {choices.length > 0 && <fieldset className={styles.damageInputs}>
          <legend>Exclude from this decision</legend>
          {choices.map(({ titleIdentityId, sourceIdentity }) => <label key={titleIdentityId}>
            <input type="checkbox" checked={excluded.includes(titleIdentityId)} onChange={(event) => {
              setExcluded(event.target.checked ? [...excluded, titleIdentityId] : excluded.filter((id) => id !== titleIdentityId));
              setPreview(null);
            }} /> Title {sourceIdentity.displayTitleNumber}, angle {sourceIdentity.angleNumber}
          </label>)}
        </fieldset>}
        {mainFeatures.filter(({ titleIdentityId }) => !excluded.includes(titleIdentityId)).map(({ bindingId, titleNumber }) =>
          <label key={bindingId}>
            <input type="checkbox" checked={resolvedMainFeatures.includes(bindingId)} onChange={(event) => {
              setResolvedMainFeatures(event.target.checked ? [...resolvedMainFeatures, bindingId] : resolvedMainFeatures.filter((id) => id !== bindingId));
              setPreview(null);
            }} /> Confirm Title {titleNumber} for the matching legacy main feature
          </label>)}
        <div className={styles.controls}>
          <button type="submit" disabled={!operator.trim() || !acceptance?.available}>Review damage acceptance</button>
          {evidence?.state === "accepted" && evidence.currentDecisionId && <button type="button" disabled={!operator.trim() || !withdrawal?.available}
            onClick={() => void inspect(evidence.currentDecisionId!)}>Review withdrawal</button>}
        </div>
      </fieldset>
    </form>
    {preview && <div className={styles.sourceSection}>
      <h3 ref={confirmation} tabIndex={-1}>{preview.action === "withdraw_title_damage" ? "Reviewed withdrawal" : "Reviewed damage acceptance"}</h3>
      <p>Checkpoint {preview.expected.checkpoint?.revision ?? "unavailable"}</p>
      {preview.blockingReasons.length > 0 && <ul>{preview.blockingReasons.map(({ code, message }) => <li key={`${code}:${message}`}>{message}</li>)}</ul>}
      {preview.action === "withdraw_title_damage" ? preview.acceptedDecision && <>
        <p>Original acceptance · {preview.acceptedDecision.id}</p>
        <p>Recorded by {preview.acceptedDecision.operator}</p>
        <DamageDecisionPaths snapshot={preview.acceptedDecision.snapshot} />
        <p>Queued claims for this decision will be blocked. Running Encode Jobs continue.</p>
      </> : <>
        {preview.content.map(({ assessmentSnapshot, titleIdentityId, sourceIdentity, included }) => {
          const title = `Title ${sourceIdentity.displayTitleNumber}, angle ${sourceIdentity.angleNumber}`;
          const bindings = preview.bindings.filter(({ playback }) => playback?.titleIdentityId === titleIdentityId);
          return <section className={styles.sourceSection} key={titleIdentityId} aria-label={title}>
            <h4>{title}</h4>
            {bindings.length > 0 && <ul className={styles.evidenceItems}>{bindings.map(({ id, mapping, playback }) =>
              playback && <li key={id}>{mapping.label ?? words(mapping.role)} · {playbackLabel(playback)}</li>)}</ul>}
            {included ? assessmentSnapshot && <div className={styles.damageAssessment}>
              <CatalogReviewTitleDamageAssessmentEvidence assessment={assessmentSnapshot} />
            </div>
              : <p>Excluded from this decision.</p>}
          </section>;
        })}
        {preview.assessment && <>
          <p>Unknown title impact · {preview.assessment.unknownTitleImpact.unrecoveredSourceSectorCount.toLocaleString()} unrecovered source sectors.</p>
          <p>Unattributed source-continuity risk · {(preview.assessment.unattributedSourceContinuityRisk?.sourceSectorCount ?? 0).toLocaleString()} source sectors.</p>
          {preview.assessment.unknownTitleImpact.reasons.length > 0 && <ul className={styles.evidenceItems}>
            {preview.assessment.unknownTitleImpact.reasons.map(({ code, message }) => <li key={code}>{message}</li>)}
          </ul>}
        </>}
        {preview.damageAcknowledgementRequired && preview.previewToken && <label className={styles.acknowledgement}>
          <input type="checkbox" checked={acknowledged} disabled={working || pending !== null}
            onChange={(event) => setAcknowledged(event.target.checked)} /> I accept the reported damage or unknown impact for this exact set.
        </label>}
      </>}
      <p>{preview.affectedWork.length ? "Affected Encode Jobs" : "No affected Encode Jobs"}</p>
      {preview.affectedWork.length > 0 && <ul>{preview.affectedWork.map(({ id, status }) => <li key={id}>{id} · {words(status)}</li>)}</ul>}
      {preview.previewToken && !pending && <button type="button" disabled={stale || working ||
        (preview.action === "accept_title_damage" && preview.damageAcknowledgementRequired && !acknowledged)} onClick={() => {
        const common = { action: preview.action, expected: preview.expected, operator: preview.operator,
          previewToken: preview.previewToken, acknowledge: true, mutationKey: createMutationKey() };
        void commit(preview.action === "withdraw_title_damage" ? { ...common, acceptedDecisionId: preview.acceptedDecisionId }
          : { ...common, evidence: preview.evidence, excludedTitleIdentityIds: preview.excludedTitleIdentityIds,
              mainFeatureResolutions: preview.mainFeatureResolutions, damageAcknowledgement: acknowledged });
      }}>{preview.action === "withdraw_title_damage" ? "Withdraw damage acceptance" : "Record Title Damage decision"}</button>}
    </div>}
    {feedback && <p ref={status} tabIndex={-1} role="status">{feedback}</p>}
    {pending && <button type="button" disabled={working} onClick={() => void commit(pending)}>Retry same damage decision</button>}
  </section>;
}
