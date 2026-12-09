import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { id, LIMIT_TIME, numeric } from "../book/catalog.js";
import { TapeDecoder, type TapeEvent } from "./delimited.js";
import { pack, type Header, type SourceSpan } from "./envelope.js";

/**
 * 递交凭条（submission slip）原件。
 *
 * 凭条与投标封套使用同一套分帧与末条摘要格式，区别只在明细记录：
 *   OPEN;1;演练编号;机构;封套编号
 *   SLIP;凭号;递交时刻;封套整文件SHA256
 *   END;明细条数;明细原始字节SHA256
 *
 * 凭条通过 OPEN 的机构/封套编号与 SLIP 行里的封套整文件摘要，把一份
 * 凭条精确绑定到某一份封套原件。任何分帧、引号、UTF-8、行数或摘要
 * 错误都会计入 faults；complete 为 false 的凭条整体不得进入复盘。
 */
export interface SlipRecord {
  slipNo: string;
  submittedAt: number;
  envelopeDigest: string;
  source: SourceSpan;
}

export interface SlipFile {
  header: Header | null;
  file: string;
  digest: string;
  bytes: number;
  records: SlipRecord[];
  complete: boolean;
  faults: { code: string; source: SourceSpan | null; message?: string }[];
}

const MAX_SLIP_ROWS = 80_000;
const MAX_FAULTS = 10_000;
const DIGEST_RE = /^[0-9a-f]{64}$/;

function expectWidth(columns: string[], width: number): void {
  if (columns.length !== width) {
    throw new Error("wrong column count for " + columns[0]);
  }
}

function parseSlip(columns: string[], source: SourceSpan): SlipRecord {
  if (columns[0] !== "SLIP") {
    throw new Error("unsupported slip action " + columns[0]);
  }
  expectWidth(columns, 4);
  return {
    slipNo: id(columns[1], "slip number"),
    submittedAt: numeric(columns[2], "submittedAt", 0, LIMIT_TIME),
    envelopeDigest: (() => {
      if (!DIGEST_RE.test(columns[3])) {
        throw new Error("envelope digest must be a sha256 hex digest");
      }
      return columns[3];
    })(),
    source,
  };
}

export class SlipReader {
  private bodyHash = createHash("sha256");
  private sourceHash = createHash("sha256");
  private readonly records: SlipRecord[] = [];
  private readonly faults: SlipFile["faults"] = [];
  private readonly parser: TapeDecoder;
  private header: Header | null = null;
  private footer = false;
  private physicalRows = 0;
  private firstRow = true;
  private size = 0;
  private output: SlipFile | undefined;

  constructor(private readonly file: string) {
    this.parser = new TapeDecoder(event => this.accept(event));
  }

  private fault(code: string, source: SourceSpan | null, message?: string): void {
    if (this.faults.length >= MAX_FAULTS) {
      throw new Error("too many invalid records in " + this.file);
    }
    this.faults.push(message ? { code, source, message } : { code, source });
  }

  private accept(event: TapeEvent): void {
    const source = { ...event.span, file: this.file };
    const before = this.firstRow;
    this.firstRow = false;
    if (event.kind === "fault") {
      this.fault(event.code, source);
      return;
    }
    if (this.footer) {
      this.fault("after_end", source);
      return;
    }
    const { columns, raw } = event;
    if (before) {
      try {
        expectWidth(columns, 5);
        if (columns[0] !== "OPEN" || columns[1] !== "1") {
          throw new Error("expected OPEN version 1");
        }
        this.header = {
          version: 1,
          tender: id(columns[2], "tender"),
          dealer: id(columns[3], "dealer"),
          envelope: id(columns[4], "envelope"),
        };
      } catch (error) {
        this.fault("header", source, (error as Error).message);
      }
      return;
    }
    if (columns[0] === "END") {
      this.close(columns, source);
      return;
    }
    this.physicalRows++;
    if (this.physicalRows > MAX_SLIP_ROWS) {
      throw new Error("slip has too many records");
    }
    this.bodyHash.update(raw);
    try {
      this.records.push(parseSlip(columns, source));
    } catch (error) {
      this.fault("operation", source, (error as Error).message);
    }
  }

  private close(columns: string[], source: SourceSpan): void {
    this.footer = true;
    const expected = this.bodyHash.digest("hex");
    try {
      expectWidth(columns, 3);
      if (numeric(columns[1], "END count", 0, MAX_SLIP_ROWS) !== this.physicalRows) {
        this.fault("body_count", source);
      }
      if (columns[2] !== expected) {
        this.fault("body_digest", source);
      }
    } catch (error) {
      this.fault("footer", source, (error as Error).message);
    }
  }

  push(bytes: Uint8Array): void {
    if (this.output) {
      throw new Error("slip already closed");
    }
    this.parser.push(bytes);
    this.sourceHash.update(bytes);
    this.size += bytes.length;
  }

  finish(): SlipFile {
    if (this.output) {
      return this.output;
    }
    this.parser.finish();
    if (!this.header) {
      this.fault("missing_header", null);
    }
    if (!this.footer) {
      this.fault("missing_end", null);
    }
    this.output = {
      header: this.header,
      file: this.file,
      digest: this.sourceHash.digest("hex"),
      bytes: this.size,
      records: this.records,
      complete: this.faults.length === 0,
      faults: this.faults,
    };
    return this.output;
  }
}

export function packSlip(
  header: Header,
  rows: string[][],
  newline: "\r\n" | "\n" = "\n",
): Buffer {
  return pack(header, rows, newline);
}

export async function readSlip(file: string, path: string, size: number): Promise<SlipFile> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile()) {
      throw new Error("expected a regular slip file");
    }
    if (before.size > BigInt(96 * 1024 * 1024)) {
      throw new Error("slip file exceeds replay byte limit");
    }
    const reader = new SlipReader(file);
    const stream = handle.createReadStream({ highWaterMark: size, autoClose: false });
    for await (const chunk of stream) {
      reader.push(chunk as Buffer);
    }
    const result = reader.finish();
    const after = await handle.stat({ bigint: true });
    if (before.size !== after.size || before.mtimeNs !== after.mtimeNs ||
        before.ctimeNs !== after.ctimeNs || BigInt(result.bytes) !== before.size) {
      throw new Error("slip input changed during replay: " + file);
    }
    return result;
  } finally {
    await handle.close();
  }
}
