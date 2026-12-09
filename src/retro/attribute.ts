import { compareReviews, type AwardDifference, type ChangeReport } from "../auction/compare.js";
import type { AwardLine } from "../auction/settlement.js";
import type { Review } from "../receipt/release.js";
import type { LateAdmission } from "./admit.js";

/**
 * 配额变动归因。
 *
 * 对每一份准入的迟达来件做“去掉它再复盘”的留一对照：
 *   effect(label) = compare(review(原件 + 其余迟达件), review(原件 + 全部迟达件))
 * 因此每份迟达来件对各期限结清、每条中签数量的边际贡献都能落到具体
 * 标签与凭号上。原中签报价（修订、数量、费率、原件字节）未变却因同档
 * 边际重分而改变数量的，标记为 original_marginal。
 */

export interface AttributedAwardChange extends AwardDifference {
  responsibleLate: string[];
  kind: "late_own" | "original_marginal" | "clearing" | "other";
  quoteUnchanged: boolean;
}

export interface LateQuotaMovement {
  tranche: string;
  label: string;
  slipNo: string | null;
  ownUnits: number;
  ownCredits: string;
  ownLines: number;
  deltaAwardsWithoutIt: number;
  beforeCutoff: number | null;
  afterCutoff: number | null;
}

export interface QuotaMovement {
  tranche: string;
  before: { demand: number; awards: number; cutoff: number | null; unsold: number };
  after: { demand: number; awards: number; cutoff: number | null; unsold: number };
  deltaAwards: number;
  deltaCutoff: number | null;
  lateDemand: { label: string; units: number }[];
  lateOwnAwards: { label: string; slipNo: string | null; units: number; credits: string }[];
  perLateDelta: { label: string; deltaAwards: number; beforeRate: number | null; afterRate: number | null }[];
}

export interface LateAttribution {
  label: string;
  slipNo: string | null;
  effect: ChangeReport;
  awardChanges: AttributedAwardChange[];
  ownLines: AwardLine[];
  quota: LateQuotaMovement[];
}

export interface RetroAttribution {
  awardChanges: AttributedAwardChange[];
  byLate: LateAttribution[];
  quotaMovements: QuotaMovement[];
}

export function awardKey(row: Pick<AwardDifference, "dealer" | "tranche" | "bid">): string {
  return JSON.stringify([row.dealer, row.tranche, row.bid]);
}

function sameQuote(a: AwardLine | null, b: AwardLine | null): boolean {
  return Boolean(a && b)
    && a!.revision === b!.revision
    && a!.offered === b!.offered
    && a!.entryRate === b!.entryRate
    && a!.evidence.sha256 === b!.evidence.sha256
    && a!.evidence.file === b!.evidence.file
    && a!.evidence.from === b!.evidence.from;
}

function classify(
  row: AwardDifference,
  lateLabels: ReadonlySet<string>,
  focusLabel: string | null,
): { kind: AttributedAwardChange["kind"]; quoteUnchanged: boolean } {
  const quoteUnchanged = sameQuote(row.before, row.after);
  if (row.after && lateLabels.has(row.after.evidence.file)) {
    return { kind: "late_own", quoteUnchanged: false };
  }
  if (quoteUnchanged && row.changed.includes("units")) {
    return { kind: "original_marginal", quoteUnchanged: true };
  }
  if (row.changed.includes("rate") || row.changed.includes("credits")) {
    return { kind: "clearing", quoteUnchanged };
  }
  return { kind: "other", quoteUnchanged };
}

function creditsSum(lines: AwardLine[]): string {
  return lines.reduce((sum, line) => sum + BigInt(line.scheduledCredits), BigInt(0)).toString();
}

export function buildAttribution(
  before: Review,
  after: Review,
  comparison: ChangeReport,
  admissions: LateAdmission[],
  leaveOneOut: Map<string, Review>,
): RetroAttribution {
  const admitted = admissions.filter(row => row.state === "admitted");
  const lateLabels = new Set(admitted.map(row => row.label));
  const slipByLabel = new Map(admitted.map(row => [row.label, row.matchedSlipNo]));

  const byLate: LateAttribution[] = admitted.map(admission => {
    const minus = leaveOneOut.get(admission.label);
    if (!minus) {
      throw new Error("missing leave-one-out review for late label " + admission.label);
    }
    const effect = compareReviews(minus, after);
    const ownLines = after.settlement.lines.filter(line => line.evidence.file === admission.label);
    const quota: LateQuotaMovement[] = after.tranches.map(tranche => {
      const lines = ownLines.filter(line => line.tranche === tranche.tranche);
      const clearing = effect.clearingChanges.find(change => change.key === tranche.tranche);
      return {
        tranche: tranche.tranche,
        label: admission.label,
        slipNo: admission.matchedSlipNo,
        ownUnits: lines.reduce((sum, line) => sum + line.awarded, 0),
        ownCredits: creditsSum(lines),
        ownLines: lines.length,
        deltaAwardsWithoutIt: clearing ? clearing.afterUnits - clearing.beforeUnits : 0,
        beforeCutoff: clearing?.beforeRate ?? tranche.cutoff,
        afterCutoff: clearing?.afterRate ?? tranche.cutoff,
      };
    }).filter(row => row.ownLines > 0 || row.deltaAwardsWithoutIt !== 0
      || effect.awardChanges.some(change => change.tranche === row.tranche));

    const awardChanges: AttributedAwardChange[] = effect.awardChanges.map(row => ({
      ...row,
      responsibleLate: [admission.label],
      ...classify(row, lateLabels, admission.label),
    }));
    return { label: admission.label, slipNo: admission.matchedSlipNo, effect, awardChanges, ownLines, quota };
  });

  // 全量 before→after 的每条变动，补上所有对它有边际贡献的迟达标签。
  const responsibleByKey = new Map<string, string[]>();
  for (const item of byLate) {
    for (const change of item.awardChanges) {
      const key = awardKey(change);
      const labels = responsibleByKey.get(key) ?? [];
      if (!labels.includes(item.label)) {
        labels.push(item.label);
      }
      responsibleByKey.set(key, labels);
    }
  }
  const awardChanges: AttributedAwardChange[] = comparison.awardChanges.map(row => {
    const key = awardKey(row);
    const responsibleLate = responsibleByKey.get(key) ?? [];
    const verdict = classify(row, lateLabels, null);
    return { ...row, responsibleLate, ...verdict };
  });

  const quotaMovements: QuotaMovement[] = before.tranches.map(beforeTranche => {
    const afterTranche = after.tranches.find(tranche => tranche.tranche === beforeTranche.tranche);
    if (!afterTranche) {
      throw new Error("retro review omits tranche " + beforeTranche.tranche);
    }
    const lateDemand = new Map<string, number>();
    for (const level of afterTranche.levels) {
      for (const share of level.order) {
        if (lateLabels.has(share.evidence.file)) {
          lateDemand.set(share.evidence.file, (lateDemand.get(share.evidence.file) ?? 0) + share.offered);
        }
      }
    }
    const lateOwnAwards: QuotaMovement["lateOwnAwards"] = [];
    for (const label of lateLabels) {
      const lines = after.settlement.lines.filter(line =>
        line.tranche === beforeTranche.tranche && line.evidence.file === label);
      if (lines.length || afterTranche.levels.some(level =>
        level.order.some(share => share.evidence.file === label))) {
        lateOwnAwards.push({
          label,
          slipNo: slipByLabel.get(label) ?? null,
          units: lines.reduce((sum, line) => sum + line.awarded, 0),
          credits: creditsSum(lines),
        });
      }
    }
    const perLateDelta = byLate.map(item => {
      const clearing = item.effect.clearingChanges.find(change => change.key === beforeTranche.tranche);
      return {
        label: item.label,
        deltaAwards: clearing ? clearing.afterUnits - clearing.beforeUnits : 0,
        beforeRate: clearing?.beforeRate ?? null,
        afterRate: clearing?.afterRate ?? null,
      };
    }).filter(row => row.deltaAwards !== 0 || row.beforeRate !== row.afterRate);
    const cutoffChanged = beforeTranche.cutoff !== afterTranche.cutoff;
    const deltaCutoff: number | null = !cutoffChanged
      ? null
      : beforeTranche.cutoff === null || afterTranche.cutoff === null
        ? null
        : afterTranche.cutoff - beforeTranche.cutoff;
    return {
      tranche: beforeTranche.tranche,
      before: { demand: beforeTranche.demand, awards: beforeTranche.awards, cutoff: beforeTranche.cutoff, unsold: beforeTranche.remaining },
      after: { demand: afterTranche.demand, awards: afterTranche.awards, cutoff: afterTranche.cutoff, unsold: afterTranche.remaining },
      deltaAwards: afterTranche.awards - beforeTranche.awards,
      deltaCutoff,
      lateDemand: [...lateDemand.entries()].map(([label, units]) => ({ label, units }))
        .sort((a, b) => a.label < b.label ? -1 : a.label > b.label ? 1 : 0),
      lateOwnAwards,
      perLateDelta,
    };
  });

  return { awardChanges, byLate, quotaMovements };
}
