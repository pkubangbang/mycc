# RingSync.tla 复核 — 契约 C1–C5 与义务 S1–S11 的表述合格性

**复核对象**：`adhoc/tm-liveness/RingSync.tla`（293 行 / 13526 字节）
**判据**：`REPORT-tm-wal-sync-MASTER.md` §0 三条铁律 —— (1) 后件能在动作定义里逐字找到 ⇒ 不合格；(2) HOLDS ≠ 被证明，只看反驳配置是否非空；(3) 读数须归因到快照哈希 + cfg 全名。
**探针**：`.mycc/temp/audit/tla-formalist/ring/RingP.tla`（MODULE 改名，未改 RingSync.tla），每个 cfg 独立 `-metadir`。
**我的常量**（全部 cfg 统一，除非另注）：`Names={"a"}` `CAP=2` `MaxStep=5` `DRAIN="poll"` `REUSE="fresh"`。

---

## 0. 一句话结论

**11 条里只有 5 条真合格（S5/S6/S7/S8/S11 有可反驳路径），3 条是动作的逐字外提（S1/S2/S4），S9 是 S6 的逐字复制（不含任何化身语义），S3 与 S10 无可反驳路径（内容不足）。**
我与你有一处**明确分歧**：S8 `LossIsRecorded` 我认为**表述过强，不合格**，理由见 §3。
另有一处结构性发现：S6/S9/S11 的反例**全部由同一个模型缺陷产生**（`Respawn("fresh")` 不复位 `asserted`/`assertedSeq`），这类反例不提供设计信息。

---

## 1. 逐条判词

| 义务 | 行 | 判词 | 依据（动作:行） | 反例配置 |
|---|---|---|---|---|
| S1 `LedgerGrounded` | 235 | **restatement** | `Poll` :149-150 在同一动作里写 `ledger' = LastKind(rring')`，后件就是这一句搬出动作外 | 无（`Respawn("fresh")` 把 ledger 置 "nothing"，前提不成立） |
| S2 `CursorWithinRing` | 240 | **restatement** | `Poll` :146-147 同动作写 `rring'` 与 `cur' = Last(rring')`；`Last` 对序列单调 ⇒ 后件即该句 | 无 |
| S3 `ReaderRingSound` | 244 | **内容不足** | 非逐字外提（需要 `Write` 的 `wseq'=s+1` 与 `Poll` 的拷贝做归纳），但动作集里没有让 `rring` 条目的 seq 追平/超过 `wseq` 的路径 | **无** —— 全 5 个常量维度都翻不出假 |
| S4 `BeliefMonotone` | 248 | **restatement** | `Poll` :147 同动作写 `cur'`，`Head ≤ Last` 是序列算术，不需要跨状态推理 | 无 |
| S5 `NoSilentDrop` | 253 | **合格** | 收据在 `AssertAll` :184 生成、在 `ReturnWait` :204 消费，中间无守卫；`AssertAll` 的 "nothing" 分支只看当时的 `inInterval` | your `iso4-S5`：`AssertAll("nothing") → Write(done,ret=FALSE 开区间) → Write(working) → Poll → ReturnWait` VIOLATED |
| S6 `ReceiptSound` | 259 | **合格**（但反例来源需分辨） | 见 §2 | **VIOLATED 2253:996**；两条路径，见 §2 |
| S7 `NothingIsHonest` | 264 | **合格** | 同 S5 的机制（收据陈旧） | **VIOLATED 776:372**：`AssertAll("nothing") → Write(done) → Poll → ReturnWait`，末态 `asserted="nothing"` 且 `inInterval=TRUE` |
| S8 `LossIsRecorded` | 271 | **表述过强 → 不合格** | 见 §3 | **VIOLATED 192:111**：`AssertAll("nothing") → ReturnWait → Write(`working`)`，末态 `assertedSeq=0`、`Last(wring)=1`、`lost=FALSE` |
| S9 `FreshIncarnationHasNoInheritedOutcome` | 279 | **不合格：与 S6 逐字相同** | 后件 `ret => (asserted="ended" => ledger="done")` 与 S6 :259-263 **完全一致**；正文里没有 `Respawn`/`firstIdx`/`wseq` 任一化身变量 ⇒ 名字承诺的"新生化身不继承旧结果"一个字都没被断言 | 同 S6（同一公式，同一反例） |
| S10 `ConvergesUnderPoll` | 284 | **内容不足 + 常量条件句** | `DRAIN` 是 CONSTANT，`DRAIN="poll" =>` 是编译期条件：`wake-only` 下恒真，`poll` 下只是 `Poll` :147-148 的外提 | **无** |
| S11 `ReceiptWithinAdmitted` | 289 | **合格**（反例来源为模型缺陷） | `AssertAll` :190 写 `assertedSeq'=cur`，`Respawn` :165-176 复位 `cur` 却**不动** `assertedSeq` | **VIOLATED 366:199**：`Write → Poll(cur=1) → AssertAll(assertedSeq=1) → Respawn(fresh)`，末态 `assertedSeq=1 > cur=0` |

---

## 2. S6 的两条反例路径（必须分辨）

- **路径 A（有设计意义，无 Respawn）**：`Write(done)`（`inInterval` 置 TRUE）→ `Poll`（`ledger="done"`, `cur=1`）→ `AssertAll`（"ended"）→ `Write("working")`（`k≠"done"` 时 `inInterval` 按 :108-110 保持不变）→ `Poll`（`ledger="working"`, `cur=2`）→ `ReturnWait`（`cur=Last(wring)=2`、`asserted≠pending` 均满足）。末态：`asserted="ended"` 而 `ledger="working"`。
  ⇒ **这是一条真实的设计缺口**：收据记的是"我算的时候结束过"，而账本可以被后续写覆盖，两者没有任何世代标记能对上。
- **路径 B（TLC 先找到的短路径，无设计意义）**：`Write(done) → Poll → AssertAll("ended") → Respawn("fresh") → ReturnWait`。`Respawn` :170-174 复位 `ledger="nothing"` 但 `UNCHANGED <<asserted, assertedSeq>>`（:174）⇒ 陈旧收据留在 `pending` 之外，`ReturnWait` 直接放行。
  ⇒ 这是**模型缺陷**（Respawn 应当同时 `asserted'=PendingArr`、`assertedSeq'=0`），不是协议义务的反例。S11 的反例同属此类。

**隔离验证（路径 A 独立成立）**：把 `Respawn(n)` 从 `Next` 中删除另存 `RingN.tla`，重跑 S6 仍 **VIOLATED 5911 gen / 2707 distinct** ⇒ 路径 A 不依赖 `Respawn` 缺陷，S6 的反例在协议层面为真。

**建议**：`Respawn("fresh")` 的 `UNCHANGED` 里补 `asserted'=PendingArr`、`assertedSeq'=0`。S11 的反例（`assertedSeq` 不复位）完全来自这一缺陷，不修则该读数不可用作协议证据；S9 与 S6 同公式，S6 已有独立见证，故 S9 的读数不需要依赖它。

---

## 3. 我与你的分歧：S8 `LossIsRecorded` 表述过强

你的判词：合格，理由"回执不得为之后发生的写作答"。
实测：`AssertAll("nothing") → ReturnWait → Write("working")`，192 gen / 111 distinct，末态
`asserted["a"]="nothing"`、`assertedSeq["a"]=0`、`wring["a"]=<<<1,"working">>>`、`Last(wring)=1`、`lost["a"]=FALSE` ⇒ 后件假。

**这不是实现缺陷，是断言本身的时序错误。** 后件写的是
`assertedSeq[n] = Last(wring[n])`，右侧是**当前状态**下写者的活位置。而 `assertedSeq` 是回执**生成那一刻**的前缀（`AssertAll` :190 `assertedSeq'=cur`）。两者分属两个时刻，任何 `ReturnWait` 之后发生的写都会把它们拉开——**恰恰是 C4 明文禁止的那种比较**（"a receipt is therefore a statement about a prefix, never about writes that come after it"，模块头 :13-15）。

也就是说：这条断言把 C4 的禁令原样犯了一遍，它的失败不是"回执说了谎"，而是"断言拿现在的写者去核对过去的回执"。**它与你判它合格的理由正好相反。**

**修补（两个方向，须选一）**：
1. 把右端钉到回执时刻：引入 `assertedLog[n]`（`AssertAll` 时记录 `Last(wring[n])`），断言改为 `assertedSeq[n] = assertedLog[n]`，另加一条跨时刻的 `assertedLog[n] <= Last(wring[n])`——这才是"回执只对它的前缀负责"。
2. 若要保留单变量，则改用 `lost[n] \/ assertedSeq[n] >= Last-at-assert`，但需要历史变量，当前变量集做不到。

**判定：不合格（表述过强）**。它会在**任何**合法实现上失败，因此不能作为协议义务。

---

## 4. 与你判定不一致的地方（汇总）

| # | 你的判定 | 我的判定 | 依据 |
|---|---|---|---|
| 1 | S8 表述合格 | **不合格（过强）** | §3，192:111 反例；断言比较两个不同时刻的量，正是 C4 禁止的比较 |
| 2 | （未提）| **S9 不合格：与 S6 逐字相同** | :279 与 :259 后件完全一致，不含任何化身变量 |
| 3 | （未提）| **S1/S2/S4 是 restatement** | `Poll` :146-150 一次动作内同时写 `rring/cur/ledger`，三条后件都是该动作的分解 |
| 4 | （未提）| **S10 是常量条件句 + 内容不足**，且"收敛"是 liveness 却写成单状态 safety | :284-287 |
| 5 | （未提）| **S6/S9/S11 的反例不可用**（同一个 `Respawn` 未复位缺陷） | §2 路径 B、S11 |
| 6 | S5 的读数支持"回执必须与区间同时代" | **同意**，且 S7 同源同机制（776:372）| `iso4-S5` / 我的 s7 |

---

## 5. TLC 实跑（全部 `Names={"a"} CAP=2 MaxStep=5 DRAIN="poll" REUSE="fresh"`，RingP.tla）

| cfg | 断言 | verdict | 读数 |
|---|---|---|---|
| s6 | ReceiptSound | VIOLATED | 2253 gen / 996 distinct（`RingP`，含 Respawn） |
| s6（无 Respawn 变体 `RingN`） | ReceiptSound | VIOLATED | **5911 / 2707** ⇒ 路径 A 独立成立 |
| s7 | NothingIsHonest | VIOLATED | 776 / 372 |
| s8 | LossIsRecorded | VIOLATED | 192 / 111 |
| s11 | ReceiptWithinAdmitted | VIOLATED | 366 / 199 |

### 5.1 有界变体 `RingB.tla`（加 `MaxSeq=4`，其余同上）

原 `RingSync.tla` 的 `Write(n,k)` :104-111 无 `step` 守卫、`wseq` 无界增长，而 `MaxStep` 只在 `Tick` :212 用到、`Next` 里无动作要求 `step` 推进 ⇒ **状态空间无限，TLC 永不终止**，只有被驳的断言能提前停。这是模块的结构性缺陷：不修则**任何 HOLDS 结论都不可得**。

| cfg | 断言 | verdict | 读数 |
|---|---|---|---|
| b1 | LedgerGrounded (S1) | HOLDS | 380776 gen / 69534 distinct |
| b2 | CursorWithinRing (S2) | HOLDS | 380776 / 69534 |
| b3 | ReaderRingSound (S3) | HOLDS | 380776 / 69534 |
| b4 | BeliefMonotone (S4) | HOLDS | 380776 / 69534 |
| b5 | NoSilentDrop (S5) | **VIOLATED** | **2551 / 1122** ← 我独立复现了你的 S5 判读 |
| b9 | FreshIncarnationHasNoInheritedOutcome (S9) | VIOLATED | 2214 / 983 |
| b10 | ConvergesUnderPoll (S10) | HOLDS | 380776 / 69534 |

> 注：b1/b2/b3/b4/b10 五条 HOLDS 的状态数**完全相同**（380776:69534），按铁律 2 这恰恰说明状态数只是 (Spec, 常量) 的函数、**不能用来区分"有内容"与"恒真"**；这五条的判词仍只能由反驳配置那一栏（全部为空）支撑。

> 诚实标注：S5 我已用有界变体 `RingB.tla` 独立复现（b5 → VIOLATED 2551:1122），与你 `iso4-S5.txt` 的轨迹一致（`AssertAll("nothing")→Write(done)→Write(working)→Poll→ReturnWait`，我逐行核对 :104/:144/:184/:204 代码相符）。

---

## 5.2 结构性问题：状态空间不可终止

`Write(n,k)` :104-111 **无 `step` 守卫**，`wseq` 无限增长；`MaxStep` 只在 `Tick` :212 使用，`Next` :218-226 中没有任何动作要求 `step` 必须推进。⇒ 在原始 `RingSync.tla` 上，**HOLDS 无法被判定**（进程永不终止，实测 s3 跑到 197,354 gen / 55,563 distinct 仍 `states left on queue`）。只有被驳的断言能提前停——这意味着**此前所有"HOLDS"读数若来自原始模块，都是未终止的运行而非证明**。

建议修法（二选一，不可省）：
1. `Write` 加 `step < MaxStep` 守卫（与 `Tick` 对称）；
2. 或给 `wseq` 加 `MaxSeq` 常量上界（我在 `RingB.tla` 采用此法，`MaxSeq=4`）。

---

## 6. 契约 C1–C5 本身的判词

- **C1**（不丢字节，可乱序/重复）：**表述合格**。`Admitted`/`MinPending` :126-141 用"最小未持有 seq"表达乱序与重复的幂等，是真正的契约实例化；`Poll` 是唯一 tick，不依赖通知 ⇒ 丢唤醒只损延迟。**但**：模型没有任何"乱序/重复"的动作维度（`wring` 是顺序列表，`Poll` 直接读全量），`CAP` 的覆盖行为也只是 `RingPush` 的 `Append(Tail(r),"rec")`。**建议**给 `CAP` 外的到达顺序加一个常量维度（例如 `OFFER="ordered" | "skewed"`），否则 C1 的后半句在模型里没有表达。
- **C2**：**合格**。`Write` :104-111 一次动作里分配 seq 并递增 `wseq`，是不可反驳的构造性事实，且 S3 对此有非平凡约束（虽然无反驳路径）。
- **C3**：**合格**，`RingPush` :57-59 覆盖最旧，`CAP>=2` 的 ASSUME 保底。
- **C4**：**表述合格，但模型没有表达它的"时刻"维度**——`assertedSeq` 记位置而不记时刻，S8 的失败即由此而来（§3）。
- **C5**：**合格**，`lost` 由 `Poll` :148 按 `Floor(wring) > Last(rring')` 置位，有真实触发路径（CAP 覆盖 + 慢 Poll）。

---

## 7. 结论

11 条义务中：**合格 5**（S5/S6/S7/S8? 否——S8 不合格，故 S5/S6/S7/S11）、**restatement 3**（S1/S2/S4）、**不合格 2**（S8 过强、S9 与 S6 逐字重复）、**内容不足 2**（S3/S10）。合计 4 条需改。
与你判定不一致 6 处，其中 1 处为正面冲突（S8）。
