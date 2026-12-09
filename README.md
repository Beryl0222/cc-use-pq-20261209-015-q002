# 多期限投标演练复核台

这是供组织内部练习的离线工具，所有机构、档位、时间、数量和结算积分都是合成数据。台席能够从收到的原件回放报价及修订，分期限演算待分量，查看拒绝原因和字节位置，生成可复算的清单，并以回执编号核对模拟确认单。程序没有市场连接。

## 使用方式

使用 Node.js 22，运行 `npm ci` 安装锁定的开发工具，然后运行 `npm test`、`npm run build`、`npm run acceptance`。综合验收会在临时目录从样例生成输入并完成收件、回放、签发、核对和异常验证。

使用 `npm run desk -- --help` 查询命令。提供 `--tape LABEL=PATH` 时，标签是台席对这份只读原件的稳定引用，可重复提供不同标签。输入文件的物理顺序不影响结论。用 `--width` 改变每次读取字节数，用 `compare --widths 1,7,4096` 核对读取宽度是否影响结果。用 `replay` 看完整诊断，`inspect` 按机构及报价编号回读原文。所有生成物写入新文件，已有文件不能覆盖。

迟达封套的单独复盘用 `retro`（别名 `retrospect`、`late-retro`）：`--tape` 仍是晨班原运行的全部原件，`--late LABEL=PATH` 是闭市后才送到台席的完整封套，`--slip LABEL=PATH` 是与迟达封套配对的递交凭条；可选 `--receipt` 当场复验原回执、`--confirmations` 继续核对原回执的确认单，`--out` 写入复盘报告。`pack-slip` 与 `pack` 用法相同，夹具 JSON 用 `"kind":"slip"` 生成凭条。复盘是独立计算与独立报告，原 `replay`/`issue`/`verify`/`check-confirmations` 的输入通道不接受 `--late`/`--slip`，迟达数据不可能混进原运行，原回执也不会被替换。

## 原件格式

UTF-8 文本以分号分隔。字段带分号、引号、回车或换行时使用双引号，内部的引号写两次。每条记录（包括末条）用 LF 或 CRLF 结束，带引号字段中的换行是正文。每份文件包括以下记录。

- `OPEN;1;演练编号;机构;封套编号`
- `BID;报价编号;修订序号;期限编号;数量;档位;时刻;备注`
- `DROP;报价编号;修订序号;时刻;备注`
- `END;明细条数;明细原始字节SHA256`

时刻用相对演练日的整数毫秒表达。末条摘要覆盖每条明细原始字节及自身的换行符，头尾不计。报告中的字节位置从 0 开始，终点不包含在区间内。无闭合或错误行只作诊断，从该文件读出的任何报价都不生效。同机构同号文件完全一致只接收一份，校验通过但内容不同则两份都待核。

## 递交凭条格式

递交凭条是与封套同等对待的只读原件，分帧、引号、换行、字节位置、`--width` 分块和末条摘要规则与封套完全相同，只把明细记录换成凭条行。每份凭条文件包括：

- `OPEN;1;演练编号;机构;封套编号`
- `SLIP;凭号;递交时刻;封套整文件SHA256`
- `END;明细条数;明细原始字节SHA256`

`封套整文件SHA256` 是对应封套文件全部字节（含 OPEN 与 END）的 SHA-256，即复盘准入时封套记录的 `digest`。凭条必须自身完整读完（OPEN 可解析、END 条数与摘要一致、零故障）才参与核对；没读完的凭条或封套都只进诊断、不进复盘。准入要求凭条与封套在演练编号、机构、封套编号和封套整文件摘要上全部对上：这使凭条能按旧原件验真，并把一份凭条精确绑定到某一份封套。

同一凭号出现在两处且绑定到不同封套（任一身份或摘要字段不同）时，该凭号判定为 `slip_no_multiple_envelopes` 冲突并整体作废，相关封套一律不准入——一份凭条不能同时证明两份不同的封套。完全一致的凭条重复回送只算一份副本。封套自填报价时刻仍受各期限左闭右开窗口约束：晚于 `closesAt` 的报价在复盘回放中照常记为 `tranche_time` 拒绝，不会因为有凭条而生效；准入报告逐条给出报价时刻与截止点的对照。

## 演练规则

按收件时刻回放已审核文件，时刻相同按机构、报价编号和修订排序。相同机构、报价、时刻和修订的多条申请视为竞争。报价可在所属期限与机构许可同时有效时登记、替换或撤回，前一笔有效版本必须连续。拒绝替换不消耗原量或版本。撤回允许以后用下一版重新登记。机构限额覆盖所有在册期限；期限、档位均由演练合同约束。

每个期限单独由低档向高档分配。边缘档按需求比例先取整，再按余数顺序补发，余数相同以原时间、机构、报价次序裁定。结清积分按该期限最后有中标量的档位计算，可用签发前后的 `diff` 查看单位、档位、积分与证据差异。

清单覆盖合同、来件、有效簿和分配。只有可核对的回放才能 `issue`，`verify` 重新计算而不只读取摘要。确认单 JSON 包含 tender、receiptSha256、rows，每行有 dealer、tranche、bid、revision、units、credits、voucher，credits 用十进制字符串。核对时同一凭号不得用于不同报价，完全一致的重复回送只算一份。

## 迟达封套单独复盘

晨班已按手中原件签发演练回执并用它核对确认单；中转迟达的完整封套即使持有截止前取得的递交凭条，也不回填、不替换原运行。复盘命令把原运行原件与迟达封套、凭条分成三条输入通道，先做凭条核对，再把**所有准入的迟达封套**与原运行原件一起交给同一套回放、分配与结清引擎重算一次反事实结果：

```bash
npm run desk -- retro \
  --terms terms.json \
  --tape Alpha=Alpha.tape --tape Beta=Beta.tape --tape Gamma=Gamma.tape \
  --late LateShort=LateShort.tape --late LateLong=LateLong.tape \
  --slip SlipShort=SlipShort.tape --slip SlipLong=SlipLong.tape \
  --width 7 --out retro.json \
  --receipt morning-receipt.json --confirmations confirmed.json
```

报告 `RetroReport` 的主要部分：

- `originalRun`：仅由 `--tape` 重算的晨班运行（`review`、`totals`、`receiptSha256`）。提供 `--receipt` 时附 `receiptCheck`，提供 `--confirmations` 时用重算的原回执结算跑完整确认单核对（`confirmationCheck`）；原回执文件与确认单始终不被改写。
- `admission`：每份迟达封套的准入/排除结论。`admitted` 记录对上的凭号、凭条标签、递交时刻和逐报价的截止对照；排除原因包括 `envelope_unreadable`、`tender_mismatch`、`dealer_unregistered`、`duplicate_late_copy`、`duplicate_of_original`、`no_verifiable_slip`、`slip_proves_multiple_envelopes`；`conflicts` 列出一凭号绑两封套的全部绑定与字节位置，`duplicateSlipCopies` 列出一致重复副本。
- `retrospectiveRun`：原原件加全部准入迟达件后的完整复盘 `Review`，因此原运行中被 `replaced`/`withdrawn` 的决策与修订链原样保留在 `book.decisions` 中。
- `comparison`：原运行到复盘的期限结清变化与逐中标变动（复用 `diff` 的 `compareReviews`）。
- `attribution`：对每份迟达来件做“去掉它”的留一对照（`byLate[].effect`），把每条配额变动标到具体标签与凭号；`awardChanges[].responsibleLate` 给出对该变动有边际贡献的全部迟达标签，`kind` 区分 `late_own`（迟达件自身报价中标或修订）、`original_marginal`（原中签报价、修订、数量与原件字节均未变，仅因同档边际重分得到不同数量）、`clearing`（结清率变化）与 `other`；`quotaMovements` 给出每个期限前后的 demand/awards/cutoff/unsold、迟达需求与中标量及每份来件的留一配额差。
- `sha256`：对报告除自身密封外的稳定规范化载荷计算的 SHA-256，可复算；结果与读取宽度无关。

复盘只生成新报告文件（`--out` 走不可覆盖的原子写入），不签发新的演练回执。原回执的验真仍用 `verify`、确认单仍用 `check-confirmations` 对 `--tape` 原原件执行；迟达件的报价证据同样带字节区间与行摘要，可用 `inspect` 或 `readEvidence` 按旧原件回读验真。
