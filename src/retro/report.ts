import { parseConfirmations, compareConfirmations, type ConfirmationReport } from "../auction/confirm.js";
import { compareReviews, type ChangeReport } from "../auction/compare.js";
import { parseTerms, type Terms } from "../book/catalog.js";
import { sha256 } from "../ingress/delimited.js";
import { readEnvelope, type Envelope } from "../ingress/envelope.js";
import { readSlip, type SlipFile } from "../ingress/slip.js";
import { issue, makeReview, stable, verify, type Review, type TapeInput } from "../receipt/release.js";
import { admitLate, type AdmissionResult, type LateAdmission } from "./admit.js";
import { buildAttribution, type RetroAttribution } from "./attribute.js";

/**
 * 迟达封套单独复盘。
 *
 * 三条输入通道严格分开：
 *   --tape  晨班原运行的只读原件（原回执与确认单仍只对这组输入负责）
 *   --late  闭市后才送到台席的完整封套
 *   --slip  与迟达封套配对的递交凭条
 * 迟达数据永远不会进入 replay/issue 的原运行；复盘是一次独立计算，
 * 产出独立报告，不签发、不替换原演练回执。
 */

export const RETRO_VERSION: 1 = 1;
export const MAX_RETRO_FILES = 256;
export const MAX_RETRO_RECORDS = 240_000;

export interface RetroOptions {
  terms: unknown;
  original: TapeInput[];
  late: TapeInput[];
  slips: TapeInput[];
  width: number;
  receipt?: unknown;
  confirmations?: unknown;
}

export interface LoadedRetroTapes {
  originalEnvelopes: Envelope[];
  lateEnvelopes: Envelope[];
  slipFiles: SlipFile[];
}

export interface OriginalRunSection {
  ready: boolean;
  envelopes: Review["book"]["envelopes"];
  totals: Review["settlement"]["totals"];
  receiptSha256: string | null;
  receiptCheck: { valid: boolean; differences: string[] } | null;
  confirmationCheck: ConfirmationReport | null;
  review: Review;
}

export interface RetroRunSection {
  ready: boolean;
  envelopes: Review["book"]["envelopes"];
  totals: Review["settlement"]["totals"];
  review: Review;
}

export interface RetroReport {
  kind: "retro-review";
  version: 1;
  tender: string;
  termsSha256: string;
  cutoffPoints: { tranche: string; opensAt: number; closesAt: number }[];
  inputs: { original: string[]; late: string[]; slips: string[] };
  originalRun: OriginalRunSection;
  admission: AdmissionResult;
  retrospectiveRun: RetroRunSection;
  comparison: ChangeReport;
  attribution: RetroAttribution;
  guarantees: {
    separateRun: true;
    originalReceiptNotReplaced: true;
    oneSlipProvesOneEnvelope: true;
    unreadableTapesExcluded: true;
  };
  sha256: string;
}

function checkLabels(groups: { name: string; inputs: TapeInput[] }[]): void {
  const seen = new Map<string, string>();
  for (const group of groups) {
    if (group.inputs.length > MAX_RETRO_FILES) {
      throw new Error(group.name + " exceeds file limit " + MAX_RETRO_FILES);
    }
    for (const input of group.inputs) {
      const owner = seen.get(input.file);
      if (owner) {
        throw new Error("duplicate input label across retro channels: " + input.file + " (" + owner + "/" + group.name + ")");
      }
      seen.set(input.file, group.name);
    }
  }
}

export async function loadRetroTapes(options: RetroOptions): Promise<LoadedRetroTapes> {
  if (!Number.isInteger(options.width) || options.width < 1 || options.width > 1024 * 1024) {
    throw new Error("width must be between 1 and 1048576");
  }
  if (!options.original.length) {
    throw new Error("retro requires at least one original-run tape");
  }
  checkLabels([
    { name: "tape", inputs: options.original },
    { name: "late", inputs: options.late },
    { name: "slip", inputs: options.slips },
  ]);
  const originalEnvelopes: Envelope[] = [];
  const lateEnvelopes: Envelope[] = [];
  const slipFiles: SlipFile[] = [];
  let recordCount = 0;
  const count = (envelope: Envelope | SlipFile): void => {
    recordCount += envelope.records.length + envelope.faults.length;
    if (recordCount > MAX_RETRO_RECORDS) {
      throw new Error("retro exceeds its retained record limit");
    }
  };
  for (const input of options.original) {
    const file = await readEnvelope(input.file, input.path, options.width);
    count(file);
    originalEnvelopes.push(file);
  }
  for (const input of options.late) {
    const file = await readEnvelope(input.file, input.path, options.width);
    count(file);
    lateEnvelopes.push(file);
  }
  for (const input of options.slips) {
    const file = await readSlip(input.file, input.path, options.width);
    count(file);
    slipFiles.push(file);
  }
  return { originalEnvelopes, lateEnvelopes, slipFiles };
}

export function assembleRetroReport(
  rawTerms: unknown,
  loaded: LoadedRetroTapes,
  options: Pick<RetroOptions, "receipt" | "confirmations"> = {},
  inputLabels?: RetroReport["inputs"],
): RetroReport {
  const terms: Terms = parseTerms(rawTerms);
  const before = makeReview(rawTerms, loaded.originalEnvelopes);
  const admission = admitLate(terms, loaded.originalEnvelopes, loaded.lateEnvelopes, loaded.slipFiles);
  const admittedEnvelopes = loaded.lateEnvelopes.filter(envelope => admission.admittedLabels.includes(envelope.file));
  const after = makeReview(rawTerms, [...loaded.originalEnvelopes, ...admittedEnvelopes]);

  const comparison = compareReviews(before, after);

  // 每份准入迟达件的留一对照，用于把配额变动归因到具体来件。
  const leaveOneOut = new Map<string, Review>();
  for (const label of admission.admittedLabels) {
    const others = admittedEnvelopes.filter(envelope => envelope.file !== label);
    leaveOneOut.set(label, makeReview(rawTerms, [...loaded.originalEnvelopes, ...others]));
  }
  const attribution = buildAttribution(before, after, comparison, admission.late, leaveOneOut);

  let receiptCheck: OriginalRunSection["receiptCheck"] = null;
  let receiptSha256: string | null = null;
  if (before.ready) {
    const originalReceipt = issue(before);
    receiptSha256 = originalReceipt.sha256;
    if (options.receipt !== undefined) {
      receiptCheck = verify(before, options.receipt);
    }
  } else if (options.receipt !== undefined) {
    receiptCheck = verify(before, options.receipt);
  }

  let confirmationCheck: ConfirmationReport | null = null;
  if (options.confirmations !== undefined) {
    if (!before.ready || !receiptSha256) {
      throw new Error("original run is not ready; cannot check its confirmation sheet");
    }
    const confirmed = parseConfirmations(options.confirmations);
    const originalReceipt = issue(before);
    confirmationCheck = compareConfirmations(
      originalReceipt.tender,
      originalReceipt.sha256,
      originalReceipt.settlement,
      confirmed,
    );
  }

  const payload: Omit<RetroReport, "sha256"> = {
    kind: "retro-review",
    version: RETRO_VERSION,
    tender: terms.id,
    termsSha256: before.termsSha256,
    cutoffPoints: terms.tranches.map(tranche => ({
      tranche: tranche.key,
      opensAt: tranche.opensAt,
      closesAt: tranche.closesAt,
    })),
    inputs: inputLabels ?? {
      original: loaded.originalEnvelopes.map(file => file.file).sort(),
      late: loaded.lateEnvelopes.map(file => file.file).sort(),
      slips: loaded.slipFiles.map(file => file.file).sort(),
    },
    originalRun: {
      ready: before.ready,
      envelopes: before.book.envelopes,
      totals: before.settlement.totals,
      receiptSha256,
      receiptCheck,
      confirmationCheck,
      review: before,
    } satisfies OriginalRunSection,
    admission,
    retrospectiveRun: {
      ready: after.ready,
      envelopes: after.book.envelopes,
      totals: after.settlement.totals,
      review: after,
    } satisfies RetroRunSection,
    comparison,
    attribution,
    guarantees: {
      separateRun: true,
      originalReceiptNotReplaced: true,
      oneSlipProvesOneEnvelope: true,
      unreadableTapesExcluded: true,
    },
  };
  return { ...payload, sha256: sha256(stable(payload)) };
}

export async function buildRetroReport(options: RetroOptions): Promise<RetroReport> {
  const loaded = await loadRetroTapes(options);
  return assembleRetroReport(options.terms, loaded, {
    receipt: options.receipt,
    confirmations: options.confirmations,
  }, {
    original: options.original.map(input => input.file),
    late: options.late.map(input => input.file),
    slips: options.slips.map(input => input.file),
  });
}

/** 供测试与外部编排使用：按标签取出复盘报告里的某条迟达准入记录。 */
export function findLateAdmission(report: RetroReport, label: string): LateAdmission {
  const row = report.admission.late.find(row => row.label === label);
  if (!row) {
    throw new Error("no late admission for label " + label);
  }
  return row;
}
