import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { pack } from "../src/ingress/envelope.js";
import { sha256 } from "../src/ingress/delimited.js";
import { SlipReader, packSlip, type SlipFile } from "../src/ingress/slip.js";
import { parseTerms } from "../src/book/catalog.js";
import { makeReview, issue, readEvidence } from "../src/receipt/release.js";
import { admitLate } from "../src/retro/admit.js";
import { assembleRetroReport, buildRetroReport, type RetroReport } from "../src/retro/report.js";
import { run } from "../src/cli.js";
import { amber, birch, cedar, bid, parse, terms } from "./fixtures.js";

const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));

function parseSlip(file: string, data: Buffer, sizes = [31]): SlipFile {
  const reader = new SlipReader(file);
  for (let offset = 0, i = 0; offset < data.length; i++) {
    const width = sizes[i % sizes.length];
    reader.push(data.subarray(offset, offset + width));
    offset += width;
  }
  return reader.finish();
}

const envelopeBytes = (dealer: string, envelope: string, rows: string[][], crlf = false): Buffer =>
  pack({ version: 1, tender: "demo", dealer, envelope }, rows, crlf ? "\r\n" : "\n");

const slipRow = (no: string, submittedAt: number, digest: string): string[] =>
  ["SLIP", no, String(submittedAt), digest];

const slipBytes = (dealer: string, envelope: string, rows: string[][], crlf = false): Buffer =>
  packSlip({ version: 1, tender: "demo", dealer, envelope }, rows, crlf ? "\r\n" : "\n");

function invoke(expected: number, ...args: string[]) {
  const result = spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", timeout: 20_000 });
  if (result.error) {
    throw result.error;
  }
  assert.equal(result.status, expected, result.stderr || result.stdout);
  return JSON.parse(expected === 2 ? result.stderr : result.stdout);
}

// ---------------------------------------------------------------------------
// 准入矩阵：凭条与封套的一一核对
// ---------------------------------------------------------------------------

test("a complete slip matching tender/dealer/envelope/digest admits the late envelope", () => {
  const late = envelopeBytes("Elm", "LateA", [bid("es", 1, "Short", 30, 65, 95)]);
  const slip = slipBytes("Elm", "LateA", [slipRow("PS-001", 96, sha256(late))]);
  const result = admitLate(terms, [], [parse("LateA", late)], [parseSlip("SlipA", slip)]);
  assert.deepEqual(result.admittedLabels, ["LateA"]);
  assert.equal(result.conflicts.length, 0);
  const row = result.late[0]!;
  assert.equal(row.state, "admitted");
  assert.equal(row.matchedSlipNo, "PS-001");
  assert.equal(row.matchedSlipFile, "SlipA");
  assert.equal(row.submittedAt, 96);
  assert.deepEqual(row.quoteChecks.map(c => [c.bid, c.beforeClose]), [["es", true]]);
});

test("one slip number binding two different envelopes poisons the slip and excludes both", () => {
  const first = envelopeBytes("Elm", "LateA", [bid("es", 1, "Short", 30, 65, 95)]);
  const second = envelopeBytes("Elm", "LateB", [bid("el", 1, "Long", 30, 70, 120)]);
  const slipA = slipBytes("Elm", "LateA", [slipRow("PS-DUP", 96, sha256(first))]);
  const slipB = slipBytes("Elm", "LateB", [slipRow("PS-DUP", 121, sha256(second))]);
  const result = admitLate(
    terms,
    [],
    [parse("LateA", first), parse("LateB", second)],
    [parseSlip("SlipA", slipA), parseSlip("SlipB", slipB)],
  );
  assert.deepEqual(result.poisonedSlipNos, ["PS-DUP"]);
  assert.equal(result.conflicts.length, 1);
  assert.equal(result.conflicts[0]!.code, "slip_no_multiple_envelopes");
  assert.equal(result.conflicts[0]!.bindings.length, 2);
  assert.deepEqual(result.admittedLabels, []);
  assert.deepEqual(result.late.map(row => [row.label, row.state, row.reason]), [
    ["LateA", "excluded", "slip_proves_multiple_envelopes"],
    ["LateB", "excluded", "slip_proves_multiple_envelopes"],
  ]);
});

test("byte-identical duplicate slip copies count as one claim", () => {
  const late = envelopeBytes("Elm", "LateA", [bid("es", 1, "Short", 30, 65, 95)]);
  const slip = slipBytes("Elm", "LateA", [slipRow("PS-001", 96, sha256(late))]);
  const result = admitLate(terms, [], [parse("LateA", late)], [
    parseSlip("SlipA", slip, [1]),
    parseSlip("SlipCopy", slip, [7]),
  ]);
  assert.deepEqual(result.admittedLabels, ["LateA"]);
  assert.equal(result.conflicts.length, 0);
  assert.equal(result.duplicateSlipCopies.length, 1);
  assert.equal(result.duplicateSlipCopies[0]!.canonicalFile, "SlipA");
  assert.equal(result.duplicateSlipCopies[0]!.duplicateFile, "SlipCopy");
});

test("unreadable slips and envelopes never enter the retrospective", () => {
  const goodLate = envelopeBytes("Elm", "LateGood", [bid("ok", 1, "Short", 10, 65, 95)]);
  const goodSlip = slipBytes("Elm", "LateGood", [slipRow("PS-GOOD", 96, sha256(goodLate))]);
  const badSlipBytes = slipBytes("Elm", "LateBadSlip", [
    slipRow("PS-BAD", 96, sha256(envelopeBytes("Elm", "LateBadSlip", [bid("x", 1, "Short", 1, 65, 95)]))),
  ]).subarray(0, 12);
  const truncatedEnvelope = envelopeBytes("Elm", "LateBroken", [bid("y", 1, "Short", 1, 65, 95)]).subarray(0, -3);

  const result = admitLate(terms, [], [
    parse("LateGood", goodLate),
    parse("LateBroken", truncatedEnvelope, [2]),
  ], [
    parseSlip("SlipGood", goodSlip),
    parseSlip("SlipBad", badSlipBytes, [2]),
  ]);
  const brokenSlip = result.slips.find(row => row.file === "SlipBad")!;
  assert.equal(brokenSlip.complete, false);
  assert.ok(brokenSlip.faults.length > 0);
  assert.deepEqual(result.admittedLabels, ["LateGood"]);
  assert.deepEqual(result.late.map(row => [row.label, row.state, row.reason]), [
    ["LateBroken", "excluded", "envelope_unreadable"],
    ["LateGood", "admitted", null],
  ]);
});

test("digest, dealer and tender mismatches are not matched by a slip", () => {
  const late = envelopeBytes("Elm", "LateA", [bid("es", 1, "Short", 30, 65, 95)]);
  const wrongDigest = slipBytes("Elm", "LateA", [slipRow("PS-WRONG", 96, "0".repeat(64))]);
  const wrongDealer = slipBytes("Birch", "LateA", [slipRow("PS-DEALER", 96, sha256(late))]);
  const foreignTender = pack({ version: 1, tender: "other", dealer: "Elm", envelope: "LateA" },
    [bid("es", 1, "Short", 30, 65, 95)]);
  const unknownDealer = envelopeBytes("Tamarack", "LateX", [bid("x", 1, "Short", 1, 65, 95)]);
  const unknownSlip = slipBytes("Tamarack", "LateX", [slipRow("PS-X", 96, sha256(unknownDealer))]);

  const result = admitLate(terms, [], [
    parse("LateWrongDigest", late),
    parse("LateWrongDealer", late),
    parse("LateForeign", foreignTender),
    parse("LateUnknownDealer", unknownDealer),
  ], [
    parseSlip("SlipWrongDigest", wrongDigest),
    parseSlip("SlipWrongDealer", wrongDealer),
    parseSlip("SlipUnknown", unknownSlip),
  ]);
  const byLabel = new Map(result.late.map(row => [row.label, row]));
  assert.equal(byLabel.get("LateWrongDigest")!.reason, "no_verifiable_slip");
  assert.equal(byLabel.get("LateWrongDealer")!.reason, "no_verifiable_slip");
  assert.equal(byLabel.get("LateForeign")!.reason, "tender_mismatch");
  assert.equal(byLabel.get("LateUnknownDealer")!.reason, "dealer_unregistered");
  assert.deepEqual(result.admittedLabels, []);
});

test("quote times at or after a tenor close are kept as rejected history, not silently admitted as awards", () => {
  const late = envelopeBytes("Birch", "LateTime", [
    bid("b2", 1, "Short", 10, 65, 399),
    bid("b3", 1, "Short", 10, 65, 400),
  ]);
  const slip = slipBytes("Birch", "LateTime", [slipRow("PS-TIME", 398, sha256(late))]);
  const loaded = { originalEnvelopes: [] as ReturnType<typeof parse>[], lateEnvelopes: [parse("LateTime", late)], slipFiles: [parseSlip("SlipTime", slip)] };
  const report = assembleRetroReport(terms, loaded);
  assert.equal(report.admission.admittedLabels[0], "LateTime");
  const decisions = report.retrospectiveRun.review.book.decisions;
  assert.deepEqual(decisions.map(row => [row.bidId, row.status, row.cause]), [
    ["b2", "applied", "placed"],
    ["b3", "rejected", "tranche_time"],
  ]);
  assert.deepEqual(report.retrospectiveRun.review.book.active.map(row => row.id), ["b2"]);
});

test("a late envelope identical to an original tape is not treated as a new incoming piece", () => {
  const same = envelopeBytes("Amber", "Batch", amber);
  const result = admitLate(terms, [parse("Alpha", same)], [parse("AlphaCopy", same)], []);
  assert.equal(result.late[0]!.reason, "duplicate_of_original");
  assert.deepEqual(result.admittedLabels, []);
});

// ---------------------------------------------------------------------------
// 完整复盘：两份迟达来件、同档边际、跨期限归因、历史保留与验真连续性
// ---------------------------------------------------------------------------

async function writeScenario(directory: string) {
  const paths: Record<string, string> = {};
  const write = async (name: string, buffer: Buffer) => {
    const path = join(directory, name);
    await writeFile(path, buffer);
    paths[name] = path;
    return path;
  };
  await writeFile(join(directory, "terms.json"), JSON.stringify(terms));

  const alpha = envelopeBytes("Amber", "Batch", amber, true);
  const beta = envelopeBytes("Birch", "Batch", birch);
  const gamma = envelopeBytes("Cedar", "Batch", cedar);
  await write("Alpha.tape", alpha);
  await write("Beta.tape", beta);
  await write("Gamma.tape", gamma);

  const lateShort = envelopeBytes("Elm", "LateElmShort", [bid("es", 1, "Short", 30, 65, 95)]);
  await write("LateShort.tape", lateShort);
  await write("SlipShort.tape", slipBytes("Elm", "LateElmShort", [slipRow("PS-ELM-S", 96, sha256(lateShort))]));

  const lateLong = envelopeBytes("Elm", "LateElmLong", [bid("el", 1, "Long", 30, 70, 120)]);
  await write("LateLong.tape", lateLong);
  await write("SlipLong.tape", slipBytes("Elm", "LateElmLong", [slipRow("PS-ELM-L", 121, sha256(lateLong))]));

  return {
    paths,
    original: [
      { file: "Alpha", path: paths["Alpha.tape"]! },
      { file: "Beta", path: paths["Beta.tape"]! },
      { file: "Gamma", path: paths["Gamma.tape"]! },
    ],
    late: [
      { file: "LateShort", path: paths["LateShort.tape"]! },
      { file: "LateLong", path: paths["LateLong.tape"]! },
    ],
    slips: [
      { file: "SlipShort", path: paths["SlipShort.tape"]! },
      { file: "SlipLong", path: paths["SlipLong.tape"]! },
    ],
  };
}

test("retro keeps the original run intact and attributes marginal quantity moves to the late pieces", async () => {
  const directory = await mkdtemp(join(tmpdir(), "tender-retro-"));
  try {
    const scenario = await writeScenario(directory);
    const originalReview = makeReview(terms, [
      parse("Alpha", await readFile(scenario.paths["Alpha.tape"]!), [13]),
      parse("Beta", await readFile(scenario.paths["Beta.tape"]!), [17]),
      parse("Gamma", await readFile(scenario.paths["Gamma.tape"]!), [19]),
    ]);
    const originalReceipt = issue(originalReview);
    const confirmations = {
      tender: originalReceipt.tender,
      receiptSha256: originalReceipt.sha256,
      rows: originalReview.settlement.lines.map((row, index) => ({
        dealer: row.dealer, bid: row.bid, tranche: row.tranche, revision: row.revision,
        units: row.awarded, credits: row.scheduledCredits, voucher: "RetroV" + index,
      })),
    };

    const report = await buildRetroReport({
      terms,
      original: scenario.original,
      late: scenario.late,
      slips: scenario.slips,
      width: 31,
      receipt: originalReceipt,
      confirmations,
    });

    // 原运行数字与已签发回执完全不变。
    assert.equal(report.originalRun.totals.units, 112);
    assert.equal(report.originalRun.totals.credits, "1120758");
    assert.equal(report.originalRun.receiptSha256, originalReceipt.sha256);
    assert.deepEqual(report.originalRun.receiptCheck, { valid: true, differences: [] });
    assert.equal(report.originalRun.confirmationCheck?.clean, true);
    assert.equal(report.originalRun.confirmationCheck?.matched, 4);
    assert.deepEqual(report.originalRun.review, originalReview);

    // 复盘是独立一次：两份迟达件准入，无冲突。
    assert.equal(report.kind, "retro-review");
    assert.equal(report.version, 1);
    assert.deepEqual(report.admission.admittedLabels.sort(), ["LateLong", "LateShort"]);
    assert.equal(report.admission.conflicts.length, 0);
    assert.equal(report.retrospectiveRun.ready, true);

    // 精确分配：Short 同档 65 三人分 60（余数+优先级裁定 b 多得 1）。
    const lines = report.retrospectiveRun.review.settlement.lines;
    const awarded = new Map(lines.map(line => [line.dealer + "/" + line.bid, line]));
    assert.equal(awarded.get("Birch/b")!.awarded, 23);
    assert.equal(awarded.get("Cedar/c")!.awarded, 22);
    assert.equal(awarded.get("Elm/es")!.awarded, 15);
    assert.equal(awarded.get("Amber/a")!.awarded, 40);
    // Long：低费率迟达件先取 30，原 tail 在残余 10 上全额边际。
    assert.equal(awarded.get("Elm/el")!.awarded, 30);
    assert.equal(awarded.get("Amber/tail")!.awarded, 10);
    assert.equal(report.retrospectiveRun.totals.units, 140);
    assert.equal(report.retrospectiveRun.totals.credits, "1401011");
    assert.equal(report.comparison.netUnits, 28);
    assert.equal(report.comparison.netCredits, "280253");

    // 每条配额变动都能指到具体迟达来件；未改报价的原中签标记为同档边际。
    const changes = new Map(report.attribution.awardChanges.map(change =>
      [change.dealer + "/" + change.tranche + "/" + change.bid, change]));
    const bChange = changes.get("Birch/Short/b")!;
    assert.equal(bChange.before!.awarded, 30);
    assert.equal(bChange.after!.awarded, 23);
    assert.deepEqual(bChange.changed, ["units", "credits"]);
    assert.equal(bChange.quoteUnchanged, true);
    assert.equal(bChange.kind, "original_marginal");
    assert.deepEqual(bChange.responsibleLate, ["LateShort"]);
    assert.equal(bChange.before!.evidence.sha256, bChange.after!.evidence.sha256);
    assert.equal(bChange.before!.evidence.file, "Beta");

    const cChange = changes.get("Cedar/Short/c")!;
    assert.equal(cChange.before!.awarded, 30);
    assert.equal(cChange.after!.awarded, 22);
    assert.equal(cChange.kind, "original_marginal");
    assert.deepEqual(cChange.responsibleLate, ["LateShort"]);

    const tailChange = changes.get("Amber/Long/tail")!;
    assert.equal(tailChange.before!.awarded, 12);
    assert.equal(tailChange.after!.awarded, 10);
    assert.equal(tailChange.quoteUnchanged, true);
    assert.equal(tailChange.kind, "original_marginal");
    assert.deepEqual(tailChange.responsibleLate, ["LateLong"]);

    const esChange = changes.get("Elm/Short/es")!;
    assert.equal(esChange.before, null);
    assert.equal(esChange.after!.awarded, 15);
    assert.equal(esChange.kind, "late_own");
    assert.deepEqual(esChange.responsibleLate, ["LateShort"]);
    assert.equal(esChange.after!.evidence.file, "LateShort");

    // 留一归因：每份来件只解释自己那条期限的变动。
    const byLabel = new Map(report.attribution.byLate.map(item => [item.label, item]));
    const shortEffect = byLabel.get("LateShort")!;
    assert.deepEqual(shortEffect.awardChanges.map(row => row.bid).sort(), ["b", "c", "es"]);
    assert.deepEqual(shortEffect.effect.clearingChanges, []);
    assert.equal(shortEffect.slipNo, "PS-ELM-S");
    const longEffect = byLabel.get("LateLong")!;
    assert.deepEqual(longEffect.awardChanges.map(row => row.bid).sort(), ["el", "tail"]);
    assert.deepEqual(longEffect.effect.clearingChanges, [
      { key: "Long", beforeUnits: 12, afterUnits: 40, beforeRate: 90, afterRate: 90 },
    ]);

    // 各期限配额表完整给出前后对照与来件需求/中标。
    const movements = new Map(report.attribution.quotaMovements.map(row => [row.tranche, row]));
    assert.deepEqual(movements.get("Short")!.before,
      { demand: 130, awards: 100, cutoff: 65, unsold: 0 });
    assert.deepEqual(movements.get("Short")!.after,
      { demand: 160, awards: 100, cutoff: 65, unsold: 0 });
    assert.deepEqual(movements.get("Short")!.lateDemand, [{ label: "LateShort", units: 30 }]);
    assert.deepEqual(movements.get("Long")!.before,
      { demand: 12, awards: 12, cutoff: 90, unsold: 28 });
    assert.deepEqual(movements.get("Long")!.after,
      { demand: 42, awards: 40, cutoff: 90, unsold: 0 });

    // 原运行中被撤回/替换的历史在复盘结果里完整保留。
    const afterDecisions = report.retrospectiveRun.review.book.decisions;
    assert.ok(afterDecisions.some(row => row.cause === "withdrawn" && row.dealer === "Cedar" && row.bidId === "remove"));
    assert.ok(afterDecisions.some(row => row.cause === "replaced" && row.dealer === "Amber" && row.bidId === "a" && row.revision === 2));
    for (const originalDecision of originalReview.book.decisions) {
      assert.ok(afterDecisions.some(row =>
        row.dealer === originalDecision.dealer && row.bidId === originalDecision.bidId
        && row.revision === originalDecision.revision && row.action === originalDecision.action
        && row.source.file === originalDecision.source.file
        && row.source.from === originalDecision.source.from && row.source.to === originalDecision.source.to),
      "original decision history missing in retro: " + originalDecision.bidId);
    }

    // 按旧原件验真：凭条行与迟达封套中标行都能按字节区间回读且摘要相符。
    const slipClaim = report.admission.claims.find(claim => claim.slipNo === "PS-ELM-S")!;
    const slipRaw = await readEvidence(slipClaim.source, scenario.slips);
    assert.match(slipRaw, /^SLIP;PS-ELM-S;96;[0-9a-f]{64}\n$/);
    const esLine = lines.find(line => line.dealer === "Elm" && line.bid === "es")!;
    const lateRaw = await readEvidence(esLine.evidence, scenario.late);
    assert.match(lateRaw, /^BID;es;1;Short;30;65;95;/);
    const bLine = lines.find(line => line.dealer === "Birch" && line.bid === "b")!;
    const originalRaw = await readEvidence(bLine.evidence, scenario.original);
    assert.match(originalRaw, /^BID;b;1;Short;45;65;86;/);

    // 报告带可复算的密封，且与读取宽度无关。
    assert.match(report.sha256, /^[0-9a-f]{64}$/);
    const wideReport = await buildRetroReport({
      terms,
      original: scenario.original,
      late: scenario.late,
      slips: scenario.slips,
      width: 4096,
      receipt: originalReceipt,
      confirmations,
    });
    assert.deepEqual(wideReport, report);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("retro report is available through the CLI with pack-slip, out file, receipt verify and confirmation check", async () => {
  const directory = await mkdtemp(join(tmpdir(), "tender-retro-cli-"));
  try {
    const termsPath = join(directory, "terms.json");
    await writeFile(termsPath, JSON.stringify(terms));
    const original = await writeScenario(directory);

    // 用 CLI 的 pack-slip 重新生成一份凭条，验证夹具通道。
    const lateShortPath = original.paths["LateShort.tape"]!;
    const digest = sha256(await readFile(lateShortPath));
    const slipFixture = join(directory, "slip-fixture.json");
    await writeFile(slipFixture, JSON.stringify({
      kind: "slip",
      header: { tender: "demo", dealer: "Elm", envelope: "LateElmShort" },
      records: [["SLIP", "PS-CLI-1", "97", digest]],
    }));
    const cliSlipPath = join(directory, "CliSlip.tape");
    const packed = invoke(0, "pack-slip", "--fixture", slipFixture, "--out", cliSlipPath);
    assert.ok(packed.bytes > 0);

    const receiptPath = join(directory, "receipt.json");
    const issueSummary = invoke(0, "issue", "--terms", termsPath,
      ...original.original.flatMap(input => ["--tape", input.file + "=" + input.path]),
      "--width", "7", "--out", receiptPath);
    assert.match(issueSummary.sha256, /^[0-9a-f]{64}$/);

    const verified = invoke(0, "verify", "--terms", termsPath,
      ...original.original.flatMap(input => ["--tape", input.file + "=" + input.path]),
      "--width", "7", "--receipt", receiptPath);
    assert.deepEqual(verified, { valid: true, differences: [] });

    const retroOut = join(directory, "retro.json");
    const summary = invoke(0, "retro", "--terms", termsPath,
      ...original.original.flatMap(input => ["--tape", input.file + "=" + input.path]),
      "--late", "LateShort=" + lateShortPath,
      "--slip", "CliSlip=" + cliSlipPath,
      "--width", "7", "--out", retroOut);
    assert.equal(summary.admitted, 1);
    assert.equal(summary.excluded, 0);
    assert.equal(summary.conflicts, 0);
    assert.equal(summary.ready, true);
    assert.equal(summary.netUnits, 0);
    assert.equal(summary.netCredits, "1");

    const report = JSON.parse(await readFile(retroOut, "utf8")) as RetroReport;
    assert.equal(report.sha256, summary.sha256);
    const b = report.attribution.awardChanges.find(row => row.bid === "b")!;
    assert.deepEqual([b.before!.awarded, b.after!.awarded], [30, 23]);
    assert.deepEqual(b.responsibleLate, ["LateShort"]);
    assert.equal(report.admission.late[0]!.matchedSlipNo, "PS-CLI-1");

    // 原回执的确认单仍走原通道核对，结果不受复盘影响。
    const receipt = JSON.parse(await readFile(receiptPath, "utf8"));
    const confirmations = {
      tender: receipt.tender,
      receiptSha256: receipt.sha256,
      rows: receipt.settlement.lines.map((row: Record<string, unknown>, index: number) => ({
        dealer: row.dealer, bid: row.bid, tranche: row.tranche, revision: row.revision,
        units: row.awarded, credits: row.scheduledCredits, voucher: "CliV" + index,
      })),
    };
    const confirmPath = join(directory, "confirm.json");
    await writeFile(confirmPath, JSON.stringify(confirmations));
    const check = invoke(0, "check-confirmations", "--terms", termsPath,
      ...original.original.flatMap(input => ["--tape", input.file + "=" + input.path]),
      "--width", "7", "--confirmations", confirmPath);
    assert.equal(check.clean, true);
    assert.equal(check.verifiedCredits, "1120758");

    // 原运行命令不接受迟达通道，迟达数据无法混进原运行。
    const separated = spawnSync(process.execPath, [cli, "replay", "--terms", termsPath,
      "--tape", "Alpha=" + original.paths["Alpha.tape"], "--late", "LateShort=" + lateShortPath],
      { encoding: "utf8" });
    assert.equal(separated.status, 2);
    assert.match(separated.stderr, /bad option: --late/);

    // 帮助中列出复盘命令与用法。
    const help = await run(["--help"]);
    const commands = help.data as { commands: Record<string, unknown> };
    assert.ok(commands.commands.retro);
    assert.ok(commands.commands.retrospect);
    assert.ok(commands.commands["late-retro"]);
    assert.ok(commands.commands["pack-slip"]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("retro rejects cross-label collisions and bad widths before reading", async () => {
  await assert.rejects(buildRetroReport({
    terms,
    original: [{ file: "same", path: "/nonexistent/a" }, { file: "same", path: "/nonexistent/b" }],
    late: [], slips: [], width: 65536,
  }), /duplicate input label/);
  await assert.rejects(buildRetroReport({
    terms,
    original: [{ file: "A", path: "/nonexistent/a" }],
    late: [], slips: [], width: 0,
  }), /width/);
  await assert.rejects(buildRetroReport({ terms, original: [], late: [], slips: [], width: 65536 }),
    /at least one original-run tape/);
  assert.throws(() => parseTerms({ id: "x" }), /tranches/);
});
