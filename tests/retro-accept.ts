import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { pack } from "../src/ingress/envelope.js";
import { packSlip } from "../src/ingress/slip.js";
import { sha256 } from "../src/ingress/delimited.js";
import { amber, birch, cedar, bid, terms } from "./fixtures.js";

const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const temp = await mkdtemp(join(tmpdir(), "tender-retro-accept-"));

function invoke(expected: number, ...args: string[]) {
  const result = spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", timeout: 20_000 });
  if (result.error) {
    throw result.error;
  }
  assert.equal(result.status, expected, result.stderr || result.stdout);
  const value = expected === 2 ? result.stderr : result.stdout;
  return JSON.parse(value);
}

async function json(name: string, payload: unknown) {
  const file = join(temp, name + ".json");
  await writeFile(file, JSON.stringify(payload));
  return file;
}

async function written(label: string, dealer: string, records: string[][], envelope = "Batch", crlf = false) {
  const path = join(temp, label + ".tape");
  const fixture = await json(label, {
    kind: "envelope",
    header: { tender: "demo", dealer, envelope },
    records,
    crlf,
  });
  const result = invoke(0, "pack", "--fixture", fixture, "--out", path);
  assert.ok(result.bytes > 0);
  return { label, path };
}

try {
  const rules = await json("terms", terms);
  const files = [
    await written("Alpha", "Amber", amber, "Batch", true),
    await written("Beta", "Birch", birch),
    await written("Gamma", "Cedar", cedar),
  ];
  const originalArgs = files.flatMap(({ label, path }) => ["--tape", label + "=" + path]);

  // --- 两份有凭条的迟达封套：同档边际重分 + 跨期限配额变化 -----------------
  const lateShortRows = [bid("es", 1, "Short", 30, 65, 95)];
  const lateLongRows = [bid("el", 1, "Long", 30, 70, 120)];
  const lateShort = await written("LateShort", "Elm", lateShortRows, "LateElmShort");
  const lateLong = await written("LateLong", "Elm", lateLongRows, "LateElmLong");

  const slipShortFixture = await json("slipShort", {
    kind: "slip",
    header: { tender: "demo", dealer: "Elm", envelope: "LateElmShort" },
    records: [["SLIP", "PS-ELM-S", "96", sha256(await readFile(lateShort.path))]],
  });
  const slipShortPath = join(temp, "SlipShort.tape");
  invoke(0, "pack-slip", "--fixture", slipShortFixture, "--out", slipShortPath);

  const slipLongFixture = await json("slipLong", {
    kind: "slip",
    header: { tender: "demo", dealer: "Elm", envelope: "LateElmLong" },
    records: [["SLIP", "PS-ELM-L", "121", sha256(await readFile(lateLong.path))]],
  });
  const slipLongPath = join(temp, "SlipLong.tape");
  invoke(0, "pack-slip", "--fixture", slipLongFixture, "--out", slipLongPath);

  // --- 一份没读完的凭条 + 对应封套：必须被排除，不影响复盘 ---------------
  const badLatePath = join(temp, "LateBad.tape");
  await writeFile(badLatePath, pack({ version: 1, tender: "demo", dealer: "Elm", envelope: "LateBad" },
    [bid("bad", 1, "Short", 5, 65, 90)]));
  const badSlipFull = packSlip({ version: 1, tender: "demo", dealer: "Elm", envelope: "LateBad" },
    [["SLIP", "PS-BAD", "91", sha256(await readFile(badLatePath))]]);
  const badSlipPath = join(temp, "SlipBad.tape");
  await writeFile(badSlipPath, badSlipFull.subarray(0, 10));

  const receiptPath = join(temp, "morning-receipt.json");
  const stamped = invoke(0, "issue", "--terms", rules, ...originalArgs, "--width", "7", "--out", receiptPath);
  const receipt = JSON.parse(await readFile(receiptPath, "utf8"));
  assert.equal(receipt.sha256, stamped.sha256);
  assert.deepEqual(invoke(0, "verify", "--terms", rules, ...originalArgs, "--width", "7", "--receipt", receiptPath),
    { valid: true, differences: [] });

  const retroOut = join(temp, "retro.json");
  const summary = invoke(0, "retro", "--terms", rules, ...originalArgs,
    "--late", "LateShort=" + lateShort.path,
    "--late", "LateLong=" + lateLong.path,
    "--late", "LateBad=" + badLatePath,
    "--slip", "SlipShort=" + slipShortPath,
    "--slip", "SlipLong=" + slipLongPath,
    "--slip", "SlipBad=" + badSlipPath,
    "--width", "7", "--out", retroOut,
    "--receipt", receiptPath);
  assert.deepEqual(summary, {
    sha256: summary.sha256,
    out: retroOut,
    admitted: 2,
    excluded: 1,
    conflicts: 0,
    ready: true,
    netUnits: 28,
    netCredits: "280253",
  });
  const report = JSON.parse(await readFile(retroOut, "utf8")) as {
    sha256: string;
    originalRun: { receiptCheck: { valid: boolean } | null; totals: { units: number; credits: string } };
    admission: {
      admittedLabels: string[];
      conflicts: unknown[];
      late: { label: string; state: string; reason: string | null; matchedSlipNo: string | null }[];
    };
    retrospectiveRun: { totals: { units: number; credits: string } };
    comparison: { netUnits: number; netCredits: string };
    attribution: {
      awardChanges: { dealer: string; tranche: string; bid: string; before: { awarded: number } | null;
        after: { awarded: number } | null; kind: string; quoteUnchanged: boolean; responsibleLate: string[] }[];
    };
  };
  assert.equal(report.sha256, summary.sha256);
  assert.equal(report.originalRun.totals.credits, "1120758");
  assert.equal(report.originalRun.receiptCheck?.valid, true);
  assert.equal(report.retrospectiveRun.totals.credits, "1401011");
  assert.deepEqual(report.admission.admittedLabels.sort(), ["LateLong", "LateShort"]);
  assert.equal(report.admission.conflicts.length, 0);
  const bad = report.admission.late.find(row => row.label === "LateBad")!;
  assert.equal(bad.state, "excluded");
  assert.equal(bad.reason, "no_verifiable_slip");
  assert.equal(bad.matchedSlipNo, null);

  const change = (dealer: string, bid: string) =>
    report.attribution.awardChanges.find(row => row.dealer === dealer && row.bid === bid)!;
  const b = change("Birch", "b");
  assert.deepEqual([b.before!.awarded, b.after!.awarded], [30, 23]);
  assert.equal(b.kind, "original_marginal");
  assert.equal(b.quoteUnchanged, true);
  assert.deepEqual(b.responsibleLate, ["LateShort"]);
  const c = change("Cedar", "c");
  assert.deepEqual([c.before!.awarded, c.after!.awarded], [30, 22]);
  assert.deepEqual(c.responsibleLate, ["LateShort"]);
  const tail = change("Amber", "tail");
  assert.deepEqual([tail.before!.awarded, tail.after!.awarded], [12, 10]);
  assert.deepEqual(tail.responsibleLate, ["LateLong"]);
  assert.equal(change("Elm", "es").after!.awarded, 15);
  assert.equal(change("Elm", "el").after!.awarded, 30);

  // --- 原回执的确认单继续用原原件核对，结论仍是干净的 --------------------
  const replay = invoke(0, "replay", "--terms", rules, ...originalArgs, "--width", "7");
  const confirmations = {
    tender: replay.tender,
    receiptSha256: receipt.sha256,
    rows: replay.settlement.lines.map((row: Record<string, string | number>, index: number) => ({
      dealer: row.dealer, bid: row.bid, tranche: row.tranche, revision: row.revision,
      units: row.awarded, credits: row.scheduledCredits, voucher: "AcceptV" + index,
    })),
  };
  const confirmPath = await json("confirmed-retro", confirmations);
  const checked = invoke(0, "check-confirmations", "--terms", rules, ...originalArgs,
    "--width", "7", "--confirmations", confirmPath);
  assert.equal(checked.clean, true);
  assert.equal(checked.matched, 4);
  assert.equal(checked.verifiedCredits, "1120758");

  // --- 一份凭号证明两份不同封套：冲突作废，两份都不进复盘 ---------------
  const conflictA = join(temp, "ConflictA.tape");
  const conflictB = join(temp, "ConflictB.tape");
  await writeFile(conflictA, pack({ version: 1, tender: "demo", dealer: "Elm", envelope: "LateConflictA" },
    [bid("ca", 1, "Short", 10, 65, 90)]));
  await writeFile(conflictB, pack({ version: 1, tender: "demo", dealer: "Elm", envelope: "LateConflictB" },
    [bid("cb", 1, "Short", 10, 65, 91)]));
  const conflictSlipA = join(temp, "ConflictSlipA.tape");
  const conflictSlipB = join(temp, "ConflictSlipB.tape");
  await writeFile(conflictSlipA, packSlip({ version: 1, tender: "demo", dealer: "Elm", envelope: "LateConflictA" },
    [["SLIP", "PS-CONFLICT", "92", sha256(await readFile(conflictA))]]));
  await writeFile(conflictSlipB, packSlip({ version: 1, tender: "demo", dealer: "Elm", envelope: "LateConflictB" },
    [["SLIP", "PS-CONFLICT", "93", sha256(await readFile(conflictB))]]));
  const conflictOut = join(temp, "conflict-retro.json");
  const conflictSummary = invoke(0, "retrospect", "--terms", rules, ...originalArgs,
    "--late", "ConflictA=" + conflictA,
    "--late", "ConflictB=" + conflictB,
    "--slip", "ConflictSlipA=" + conflictSlipA,
    "--slip", "ConflictSlipB=" + conflictSlipB,
    "--out", conflictOut);
  assert.equal(conflictSummary.conflicts, 1);
  assert.equal(conflictSummary.admitted, 0);
  assert.equal(conflictSummary.excluded, 2);
  assert.equal(conflictSummary.netUnits, 0);
  const conflictReport = JSON.parse(await readFile(conflictOut, "utf8")) as {
    admission: {
      conflicts: { slipNo: string; bindings: unknown[] }[];
      late: { label: string; state: string; reason: string }[];
    };
    comparison: { awardChanges: unknown[]; clearingChanges: unknown[] };
  };
  assert.equal(conflictReport.admission.conflicts[0]!.slipNo, "PS-CONFLICT");
  assert.equal(conflictReport.admission.conflicts[0]!.bindings.length, 2);
  assert.deepEqual(
    conflictReport.admission.late.map(row => [row.label, row.reason]).sort(),
    [["ConflictA", "slip_proves_multiple_envelopes"], ["ConflictB", "slip_proves_multiple_envelopes"]],
  );
  assert.equal(conflictReport.comparison.awardChanges.length, 0);
  assert.equal(conflictReport.comparison.clearingChanges.length, 0);

  console.log("迟达凭条准入、单独复盘、同档边际归因、冲突凭条拦截、原回执确认单延续通过");
} finally {
  await rm(temp, { recursive: true, force: true });
}
