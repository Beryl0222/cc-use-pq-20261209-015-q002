import type { Terms } from "../book/catalog.js";
import type { Envelope, Header, SourceSpan } from "../ingress/envelope.js";
import type { SlipFile } from "../ingress/slip.js";

/**
 * 迟达封套与递交凭条的核对与准入。
 *
 * 准入是复盘与原运行之间的闸门：只有完整读完、身份与某份完整凭条
 * 逐字段对上（演练编号、机构、封套编号、封套整文件 SHA256）的迟达
 * 封套才会进入单独复盘。同一凭号绑定两份不同封套时，该凭号整体
 * 作废，相关封套一律不准入；完全一致的重复回送只算一份。
 */

export interface SlipClaim {
  slipNo: string;
  tender: string;
  dealer: string;
  envelope: string;
  submittedAt: number;
  envelopeDigest: string;
  file: string;
  source: SourceSpan;
}

export interface QuoteTimeCheck {
  bid: string;
  revision: number;
  tranche: string;
  at: number;
  closesAt: number | null;
  beforeClose: boolean | null;
}

export type LateState = "admitted" | "excluded";

export type ExclusionReason =
  | "envelope_unreadable"
  | "tender_mismatch"
  | "dealer_unregistered"
  | "duplicate_late_copy"
  | "duplicate_of_original"
  | "no_verifiable_slip"
  | "slip_proves_multiple_envelopes";

export interface LateAdmission {
  label: string;
  digest: string;
  bytes: number;
  complete: boolean;
  header: Header | null;
  state: LateState;
  reason: ExclusionReason | null;
  message: string | null;
  matchedSlipNo: string | null;
  matchedSlipFile: string | null;
  submittedAt: number | null;
  quoteChecks: QuoteTimeCheck[];
  beforeDeadlineCount: number;
  afterDeadlineCount: number;
}

export interface SlipConflict {
  slipNo: string;
  code: "slip_no_multiple_envelopes";
  bindings: SlipClaim[];
}

export interface DuplicateSlipCopy {
  slipNo: string;
  canonicalFile: string;
  duplicateFile: string;
  source: SourceSpan;
}

export interface SlipSummary {
  file: string;
  digest: string;
  bytes: number;
  complete: boolean;
  records: number;
  header: Header | null;
  faults: SlipFile["faults"];
}

export interface AdmissionResult {
  slips: SlipSummary[];
  claims: SlipClaim[];
  conflicts: SlipConflict[];
  duplicateSlipCopies: DuplicateSlipCopy[];
  late: LateAdmission[];
  admittedLabels: string[];
  poisonedSlipNos: string[];
}

const plainOrder = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

function bindingSignature(claim: Pick<SlipClaim, "tender" | "dealer" | "envelope" | "submittedAt" | "envelopeDigest">): string {
  return JSON.stringify([claim.tender, claim.dealer, claim.envelope, claim.submittedAt, claim.envelopeDigest]);
}

function quoteChecksFor(terms: Terms, envelope: Envelope): QuoteTimeCheck[] {
  const tranches = new Map(terms.tranches.map(tranche => [tranche.key, tranche]));
  const checks: QuoteTimeCheck[] = [];
  for (const action of envelope.records) {
    if (action.type !== "bid") {
      continue;
    }
    const tranche = tranches.get(action.tranche);
    const closesAt = tranche?.closesAt ?? null;
    checks.push({
      bid: action.bidId,
      revision: action.revision,
      tranche: action.tranche,
      at: action.at,
      closesAt,
      beforeClose: closesAt === null ? null : action.at < closesAt,
    });
  }
  return checks;
}

export function admitLate(
  terms: Terms,
  originals: Envelope[],
  lateEnvelopes: Envelope[],
  slipFiles: SlipFile[],
): AdmissionResult {
  const dealers = new Map(terms.dealers.map(dealer => [dealer.id, dealer]));

  const slips: SlipSummary[] = slipFiles.slice().sort((a, b) => plainOrder(a.file, b.file)).map(file => ({
    file: file.file,
    digest: file.digest,
    bytes: file.bytes,
    complete: file.complete,
    records: file.records.length,
    header: file.header,
    faults: file.faults,
  }));

  // 只采纳完整读完的凭条；有任何分帧或摘要故障的凭条整体出局。
  const claims: SlipClaim[] = [];
  for (const file of slipFiles.slice().sort((a, b) => plainOrder(a.file, b.file))) {
    if (!file.complete || !file.header) {
      continue;
    }
    for (const record of file.records) {
      claims.push({
        slipNo: record.slipNo,
        tender: file.header.tender,
        dealer: file.header.dealer,
        envelope: file.header.envelope,
        submittedAt: record.submittedAt,
        envelopeDigest: record.envelopeDigest,
        file: file.file,
        source: record.source,
      });
    }
  }

  // 按凭号归组：同一凭号只能指向同一份封套绑定；出现两种绑定即冲突作废。
  const bySlipNo = new Map<string, SlipClaim[]>();
  for (const claim of claims) {
    const group = bySlipNo.get(claim.slipNo) ?? [];
    group.push(claim);
    bySlipNo.set(claim.slipNo, group);
  }
  const conflicts: SlipConflict[] = [];
  const duplicateSlipCopies: DuplicateSlipCopy[] = [];
  const poisonedSlipNos = new Set<string>();
  const canonicalBySlipNo = new Map<string, SlipClaim>();
  for (const [slipNo, group] of bySlipNo) {
    const distinct = new Map<string, SlipClaim>();
    for (const claim of group) {
      const signature = bindingSignature(claim);
      if (!distinct.has(signature)) {
        distinct.set(signature, claim);
      }
    }
    const ordered = group.slice().sort((a, b) =>
      plainOrder(a.file, b.file) || a.source.from - b.source.from || a.source.to - b.source.to);
    canonicalBySlipNo.set(slipNo, ordered[0]!);
    if (distinct.size > 1) {
      poisonedSlipNos.add(slipNo);
      conflicts.push({
        slipNo,
        code: "slip_no_multiple_envelopes",
        bindings: [...distinct.values()].sort((a, b) =>
          plainOrder(a.file, b.file) || a.source.from - b.source.from),
      });
      continue;
    }
    const canonical = ordered[0]!;
    for (const copy of ordered.slice(1)) {
      duplicateSlipCopies.push({
        slipNo,
        canonicalFile: canonical.file,
        duplicateFile: copy.file,
        source: copy.source,
      });
    }
  }

  const originalDigests = new Set(originals.map(file => file.digest));
  const seenLateDigests = new Set<string>();
  const late: LateAdmission[] = [];
  const admittedLabels: string[] = [];

  for (const envelope of lateEnvelopes.slice().sort((a, b) => plainOrder(a.file, b.file))) {
    const quoteChecks = envelope.header ? quoteChecksFor(terms, envelope) : [];
    const base: LateAdmission = {
      label: envelope.file,
      digest: envelope.digest,
      bytes: envelope.bytes,
      complete: envelope.complete,
      header: envelope.header,
      state: "excluded",
      reason: null,
      message: null,
      matchedSlipNo: null,
      matchedSlipFile: null,
      submittedAt: null,
      quoteChecks,
      beforeDeadlineCount: quoteChecks.filter(check => check.beforeClose === true).length,
      afterDeadlineCount: quoteChecks.filter(check => check.beforeClose === false).length,
    };
    const reject = (reason: ExclusionReason, message: string): LateAdmission => {
      base.reason = reason;
      base.message = message;
      late.push(base);
      return base;
    };

    if (!envelope.complete || !envelope.header) {
      const codes = envelope.faults.map(fault => fault.code).join(",") || "not_read";
      reject("envelope_unreadable", "late envelope was not fully read: " + codes);
      continue;
    }
    const header = envelope.header;
    if (header.tender !== terms.id) {
      reject("tender_mismatch", `envelope tender ${header.tender} != terms ${terms.id}`);
      continue;
    }
    if (!dealers.has(header.dealer)) {
      reject("dealer_unregistered", "dealer " + header.dealer + " is not registered in terms");
      continue;
    }
    if (originalDigests.has(envelope.digest)) {
      reject("duplicate_of_original", "late envelope is byte-identical to an original-run tape");
      continue;
    }
    if (seenLateDigests.has(envelope.digest)) {
      reject("duplicate_late_copy", "identical late envelope already admitted from another label");
      continue;
    }

    const matches = claims.filter(claim =>
      claim.tender === header.tender &&
      claim.dealer === header.dealer &&
      claim.envelope === header.envelope &&
      claim.envelopeDigest === envelope.digest);
    const validMatches = matches.filter(claim => !poisonedSlipNos.has(claim.slipNo));

    if (matches.length === 0) {
      reject("no_verifiable_slip",
        "no complete slip binds " + header.dealer + "/" + header.envelope + " digest " + envelope.digest);
      continue;
    }
    if (validMatches.length === 0) {
      const poisoned = [...new Set(matches.map(claim => claim.slipNo))].join(",");
      reject("slip_proves_multiple_envelopes",
        "slip number(s) " + poisoned + " each bind more than one distinct envelope; none may prove this one");
      continue;
    }

    const chosen = validMatches.slice().sort((a, b) =>
      plainOrder(a.file, b.file) || a.source.from - b.source.from)[0]!;
    const canonical = canonicalBySlipNo.get(chosen.slipNo) ?? chosen;
    base.state = "admitted";
    base.matchedSlipNo = canonical.slipNo;
    base.matchedSlipFile = canonical.file;
    base.submittedAt = canonical.submittedAt;
    seenLateDigests.add(envelope.digest);
    admittedLabels.push(envelope.file);
    late.push(base);
  }

  return {
    slips,
    claims,
    conflicts: conflicts.sort((a, b) => plainOrder(a.slipNo, b.slipNo)),
    duplicateSlipCopies,
    late,
    admittedLabels: admittedLabels.sort((a, b) => plainOrder(a, b)),
    poisonedSlipNos: [...poisonedSlipNos].sort((a, b) => plainOrder(a, b)),
  };
}
