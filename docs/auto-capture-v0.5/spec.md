# CC-memory v0.5 auto-capture Spec

> **狀態（2026-07-15）**：Delivered（M1-M6 已交付 2026-07-08；auto-capture 可靠性契約於 2026-07-15 修訂）。本檔是 SDD（Spec-Driven Development，規格驅動開發）三件套之一，與 [plan.md](plan.md)、[task.md](task.md) 共同取代 v0.4 Phase C auto-capture（自動採集）休眠設計。
>
> **2026-07-16 執行語意修訂**：依正式決策卡 `DEC-20260716T092938Z-cross-client-hook-driven-memory-flow`，Claude Code 與 Codex 共用 hooks；PostToolUse 只 append spool，Stop／SessionStart quick-kick systemd oneshot（快速啟動單次服務）。auto-capture 不設 timer；reminder／Todoist 才使用 systemd timers（定時器）。
>
> **資料來源**：`CLAUDE.md`、`docs/INDEX.md`、`docs/spec.md`、`docs/superpowers/specs/2026-04-22-auto-capture-design.md`、`docs/superpowers/plans/2026-04-23-v04-phase-c-implementation.md`、`docs/personal-hub/*`、`src/db/schema.ts`、`sql/migrations/0000-0010*.sql`、`scripts/test-db-setup.ts`、`src/services/{delivery-queue,scope-policy,tool-policy,memories,feedback}.ts`、`src/utils/embedding.ts`。
>
> **AGPL-3.0 紅線**：claude-mem 的原始碼、prompt（提示詞）文字、schema DDL（資料定義語言）不得逐字搬入本 repo（程式庫）。本 SDD 只引用概念層：hook（掛鉤）佈局、queue（佇列）語義、observation（觀察紀錄）taxonomy（分類法）、`discovery_tokens`（載入成本標記）與 3 層 retrieval（檢索）工作流。

---

## Context（脈絡）

v0.4 Phase C 於 2026-04-22 到 2026-04-23 完成規劃，但未實作。2026-07-05 repo（程式庫）盤點後，該設計有兩類問題：

1. **差距本質不同**：v0.4 把取代 claude-mem 建模成 Stop hook 產 session summary（工作階段摘要），但 claude-mem 的核心是 PostToolUse hook + background worker（背景工作程序）產細粒度 observation，並用 3 層 token（語彙單位）節約檢索。
2. **部署前提過期**：Zeabur 已切到 Coolify + SSH tunnel（通道）；單 DB（資料庫）已變 project/personal 雙 DB；migration 編號已到 0010；read-only（唯讀）與 allowlist（白名單）雙層 guard（防線）已上線。

本輪不在舊 v0.4 文件上補丁。v0.4 文件保留為歷史與決策溯源；v0.5 重開 SDD，因為資料模型、capture（擷取）管線、注入模型與檢索工作流都變成新架構。

### 2026-07-05 RAM 量測摘要

方法：本機以 `ps` RSS（常駐記憶體）實測，並用 PID（Process ID，程序識別碼）鏈驗證常駐件來源。

| 常駐件 | RSS |
|---|---:|
| chroma-mcp（Chroma 向量庫 sidecar） | 約 1.27GB |
| worker-service.cjs（bun 常駐 daemon） | 約 85MB |
| 殘留 mcp-server.cjs 多程序 | 約 55MB |
| **合計常駐** | **約 1.4GB RAM** |

磁碟另佔約 2.6GB。v0.5 的 RAM 三紅線目標是：取代完成並停用 claude-mem 後，回收上述本機常駐成本；CC-memory 細粒度資料改由遠端 PostgreSQL + pgvector 承擔。

### 為什麼是 v0.5，不是 v0.4 refresh

| 判斷 | v0.4 | v0.5 |
|---|---|---|
| 設計地基 | `session_summaries` 單表 | `observations` + `project_memories(type='session')` rollup（彙總） |
| 採集入口 | Stop hook 同步 Claude CLI subprocess（子程序） | PostToolUse 只 append（附加）本地 spool（緩衝暫存區）；Stop append sentinel 後 quick-kick systemd worker；SessionStart quick-kick backlog |
| LLM（大型語言模型） | Claude CLI，吃 subscription（訂閱） | 遠端 Gemini Flash，`CC_CAPTURE_LLM` 可切，無 key 靜默停用（**2026-07-07 使用者拍板改回 claude-cli 預設**：成本前提反轉——訂閱已付、Gemini 需另付 API 費；worker cron 內短暫 subprocess 無 v0.4 hook 同步問題。見 Constraints 紅線 3）**後記 2026-08-23**：正式 unit 改 codex-cli（主力；`CC_CAPTURE_LLM=codex-cli`）+ claude-cli fallback（`CC_CAPTURE_LLM_FALLBACK=claude-cli`）；gemini-flash 仍可切。見紅線 3 後記。 |
| 注入 | 固定 N+M 筆全文 | Recent Activity（近期活動）輕索引（2026-12-05 起注入列不再標 `discovery_tokens`，search 結果仍標） |
| 檢索 | `cc_memory_search` 單層回全文 | search 輕索引 → timeline（時間軸）→ batch get observations（批次取觀察紀錄） |
| 成本/RAM | 可能有本機常駐 daemon（守護程序）誘惑 | 明確禁止常駐 daemon；hook 不走網路、不 spawn LLM |

### v0.4 決策覆寫表

| v0.4 舊決策 | v0.5 新決策 | 覆寫原因 | 受影響文件（grep 來源） | Cascade（連鎖影響） |
|---|---|---|---|---|
| `session_summaries` 是 auto-capture 主表 | 新增 `observations` 主表；session rollup 寫進既有 `project_memories(type='session')` | 細粒度 observation 是 PostToolUse worker 與 3 層 retrieval 的地基 | `docs/superpowers/specs/2026-04-22-auto-capture-design.md` §Data Model、§Non-goals；`docs/plan.md` §Data Model；`docs/task.md` M1 | M1 schema 改寫；M3 search 結果單位改 rollup；M4 注入改 rollup index；benchmark 對比單位重定 |
| `observations` 是 Stage 2 non-goal | v0.5 M1 必做 `observations` | 四大 gap 中 #3/#4 直接缺地基 | 舊 design §Non-goals/Future Roadmap；`docs/INDEX.md` 長期目標 | v0.4 舊 SDD 標 superseded；v0.5 不再稱 Stage 2 |
| Stop hook 同步跑 capture-runner + Claude CLI | PostToolUse 僅 O(1) local append；Stop append sentinel 後 fail-open quick-kick；SessionStart quick-kick backlog；systemd worker 批次抽取 | RAM 紅線與 RTT（來回延遲）風險；不能讓 tool use（工具呼叫）或 session 結束等待遠端 DB/LLM | 舊 design §Capture Pipeline；`docs/plan.md` §Phase C 新增 services；舊 plan M2；正式 decision card | M2 拆 hook 與 worker；新增 spool 可靠性 Gate；Claude Code/Codex 共用語意 |
| Claude CLI subprocess 摘要 | Gemini Flash 預設，`CC_CAPTURE_LLM` 可切；缺 key 靜默停用（**後記 2026-07-07**：預設改回 `claude-cli`——使用者拍板不為 Gemini 另付 API 費；當年否定 Claude CLI 的 RAM/延遲顧慮針對 hook 同步 spawn，v0.5 的 cron worker 批次架構已消解；gemini-flash 降為可切選項）**後記 2026-08-23**：正式 unit 主力改 codex-cli（Claude/Codex 共用對話歷史 + 分散配額）；claude-cli/haiku 降為自動 fallback（退回）；預設程式碼值仍 `claude-cli`，unit 以 `CC_CAPTURE_LLM=codex-cli` 覆蓋。 | 本機不跑重型子程序；成本與 RAM 可控；對齊批量任務用便宜模型規則 | 舊 design §Claude CLI 呼叫；`docs/plan.md` env `CC_MEMORY_CLAUDE_MODEL` | env 全改；品質閘要記模型名；LLM 驗證失敗進 dead-letter（死信） |
| 固定 N summary + M manual 全文注入 | Recent Activity 輕索引 + `discovery_tokens` | token 經濟學：先低成本看索引，再按需展開 | 舊 design §SessionStart Re-inject；`docs/task.md` M4 | M4 增 token budget（預算）硬上限、截斷測試、污染防線 |
| `cc_memory_search` 跨表加權後回全文 | `cc_memory_search` 回輕索引，不破 `SearchResultEnvelope`（搜尋結果信封）；新增 `cc_memory_timeline`、`cc_memory_get_observations` | 3 層 retrieval 才能同時省 token 與保細節 | 舊 design §Retrieval；`src/services/types.ts`；`src/services/feedback.ts` | M3 新工具；`search_feedback` 寫入形狀相容性 Gate |
| 同一 session 一筆 active canonical summary | 保留 per-session canonical（每 session 單一標準列）語義；rollup 改寫 `project_memories(type='session')`，`idempotency_key=capture:v05:<project>:<session>`，後續 harvest 走 upsert update | 避免同 session 多個 harvest window 稀釋注入索引、search top-K 與品質閘對比單位 | 舊 design §Data Model partial unique；舊 plan M2 capture-runner；`docs/spec.md` Phase C | M2b 更新 rollup metadata；M3/M4/M6 都以 canonical rollup 去重；observations 仍 append-only |
| refine promote/merge/edit/delete 全做 | v0.5 只做 `refine_delete` | v0.5 先建 capture/檢索閉環，降低寫入面積；promote/merge/edit 延後 | 舊 design §Refine Tools；舊 plan M1 | tool-policy 新增 1 個 write tool；audit 範圍縮小 |
| migration 0006/0007、Zeabur、248 tests | migration 0011-0013 起；0012/0013 補 observations 分側 CHECK；Coolify project/personal/test 三側；592 tests + lint 基準 | repo 現況已變，舊 Gate 失真 | `sql/migrations/0007-0010*.sql`、`scripts/test-db-setup.ts`、`docs/personal-hub/prod-runbook.md` | plan/task Gate 全換；migration journal 政策明文化 |
| `SKIP_TOOLS` 雙節流是主節流 | hook 端只做廉價 SKIP_TOOLS；真正 batching/claim 在 worker | hook 必須 <20ms、try/catch 永不 throw；worker 才能有 lease/retry/dead-letter | 舊 design §SKIP_TOOLS、§Risk 1 | M2a/M2b 責任分界；spool HWM（high-water mark，高水位）規格 |

## Goals

1. **取代 claude-mem 的自動記憶核心**：Claude Code／Codex 的 PostToolUse/Stop/SessionStart hooks 無感側錄並 quick-kick systemd worker，批次產 session rollup + observations。
2. **維持 CC-memory 既有優勢**：PostgreSQL + pgvector（向量擴充模組）+ Gemini embedding（向量嵌入）+ cross-device（跨裝置）同步，不退回本機 SQLite/Chroma。
3. **把 RAM 成本壓到本機近零常駐**：不新增常駐 daemon，不新增本機 DB sidecar（旁掛服務）；RAM 量測摘要中的 claude-mem 常駐成本是停用後的回收目標。
4. **提供 token 經濟學**：SessionStart 注入與 search 都先給輕索引，讓 agent 按需付費展開；search 結果附 `discovery_tokens`（2026-12-05 起 SessionStart 注入列不再印這一欄）。
5. **用資料判斷 Go/No-Go**：benchmark 降為 advisory（參考用），不再是啟用前置硬閘門（2026-08-23 拍板）；上線走 canary + 觀察窗 + 使用者核准長跑。七項 Go/No-Go 清單見 `memory-ops-cutover.md` §9。
6. **所有 schema 變更 additive（增量）且雙側一致**：project/personal/test 三側欄位一致；per-DB CHECK constraint 只放各側不變量。

## User Stories

### US-V5-1：全自動 capture，不用手動 `/save-memory`

**作為** 每天長時間使用 Claude Code 的開發者，我希望每次有實質 tool use 後，CC-memory 自動記錄工作步驟，**以便** 我不用記得手動存記憶。

驗收條件：
- PostToolUse hook 對非 skip 類工具 append 一行 thin JSONL（薄 JSON Lines）到本地 spool，hook 目標 <20ms。
- Stop hook append session sentinel（哨兵） `{transcript_path, hwm_offset}` 後 quick-kick service；hook 本身不呼叫遠端服務或 LLM。
- SessionStart quick-kick backlog；是否注入 Recent Activity 由獨立 flag 控制。
- systemd oneshot worker 批次處理 spool，產出 1 筆 rollup + N 筆 observations，跑完即退。

### US-V5-2：worker 故障不阻塞 Claude Code

**作為** 正在工作的使用者，我希望 DB tunnel 斷線、Gemini key 缺失或 LLM 輸出壞掉時，Claude Code 仍照常跑，**以便** 記憶系統故障不變成本業故障。

驗收條件：
- hook 永不 throw；任何錯誤只寫本地 debug log（除錯紀錄）或略過。
- worker 起手 health check（健康檢查）DB/SSH tunnel；失敗只累積 spool 並 stdout 告警，不在 stderr 無限刷重試。
- LLM schema 驗證失敗：version 2 capture state（第二版擷取狀態）以 path hash、原始 transcript byte range 與內容 hash 組成穩定 retry key；第 1-4 次 hold（保留 checkpoint、不寫 DB），第 5 次只 park 該 chunk（寫 dead-letter、越過該 chunk 並停止該 session 本 tick）。429 與 tick budget yield 不計 attempts；後續區間於下一個 tick 繼續。
- Claude CLI 抽取子程序必須使用 `--safe-mode --effort low`、停用 tools（工具）與 session persistence（工作階段持久化）、以 `--system-prompt` 取代預設 Claude Code 上下文，並用原生 JSON Schema（JSON 結構綱要）限制欄位與最多 8 個可合併 observations。抽取屬 bounded transformation（有界轉換），不得繼承互動式 coding agent（程式代理）的高思考強度。Claude 預設 chunk 為 32 KiB；chunk 發生 timeout 或 prompt-too-long 時立即二分，將 split hint（分割提示）原子保存於 v2 state，不增加 terminal retry attempt。若本 tick budget 先用完，下輪必須依內容 hash 驗證過的最小 nested／ancestor hint boundary（巢狀／祖先提示邊界）從較小 leaf 或下一個 sibling 繼續；checkpoint 改變父區間後也不得重試已知過大的父 chunk。維持 production Haiku 與 75 秒 timeout，不以加長 timeout 掩蓋上下文與輸出無上限問題。不得使用會停用訂閱登入的 `--bare`。
- 真實 LLM 終局錯誤每次保存 retry state 後，都輸出只含母 session ID、path hash prefix、byte range、錯誤類別與 attempts 的 `retry-pending` warning；不得輸出逐字稿或完整本機路徑。第一次 warning 即為告警事件，第 5 次另輸出 `parked-window`。
- worker 啟動 Claude call 前必須預留 `CC_CAPTURE_CLAUDE_TIMEOUT_MS + 15s` 的 call/DB/state 收尾時間；剩餘 tick budget 不足時直接 `yielded`，不得啟動可能越過 270 秒 wrapper hard timeout 的新 call。這個 yield 不增加 retry 或 split hint。
- spool 記錄含有效 transcript path、但來源檔不可讀或短於已記錄 boundary 時，以 path hash、原始 range 與固定 `TRANSCRIPT_SOURCE_UNAVAILABLE` hash 組成穩定 retry key；第 1-4 次 hold 並輸出不含完整路徑的 warning，第 5 次寫 `model=none` 的 metadata-only dead-letter、只越過該 range 並停止該 session 本 tick。只有來源可讀且長度達 boundary 才清除重試。空字串或 null path 維持既有 informational count（資訊性計數），不套用此告警／隔離流程。

### US-V5-3：細粒度 observation 可下鑽

**作為** 需要回憶某個修 bug（錯誤修復）步驟的開發者，我希望 search 先看到索引，再用 timeline/get 取回當時的 facts（事實）、files（檔案）與 narrative（敘述），**以便** 不用一次載入整個 session。

驗收條件：
- `observations` 欄位含 `type`、`concepts`、`facts`、`files`、`session_id`、`embedding vector(1536)`、`discovery_tokens`。
- `cc_memory_get_observations` 支援批次 ids，單次回多筆全文。
- archived（已封存） observation 不進 search/timeline/get。

### US-V5-4：SessionStart 自動注入 Recent Activity 索引

**作為** 開新 session 的使用者，我希望 Claude 看到最近活動清單與讀取成本，**以便** 它能自行決定是否展開細節。

驗收條件：
- `CC_MEMORY_INJECT_RECENT=off` 預設關閉；~~併用期只 capture，不注入~~（2026-08-23 後記：併用期／筆數門檻降為 advisory，上線改依 `memory-ops-cutover.md` §9 canary 制。）
- 開啟後注入兩區：rollup 索引列（每列含 rollup id（下鑽識別）、更新時間、active observation 筆數與摘要節錄），以及本專案最近的 active observation 標題（時間／類型／標題，不含全文；2026-12-05 加）。~~每列含 `discovery_tokens`~~（2026-12-05 改：注入文字不再印 `discovery_tokens`，該值仍存在 metadata 供 search 顯示；observation ids 從未印進注入文字。列數、摘要長度、短對話門檻與預算規則見 `plan.md` §Injection Pollution Defense。）
- rollup 的 `discovery_tokens` 寫入時存於 `metadata.capture.discovery_tokens`；注入器只讀，不即時計算。
- 注入內容不寫 `search_feedback`，也不被 capture worker 反向摘要。

### US-V5-5：3 層 retrieval 省 token

**作為** 主 agent，我希望先用 `cc_memory_search` 找輕索引，再用 `cc_memory_timeline` 看前後脈絡，最後批次 `cc_memory_get_observations` 讀全文，**以便** 只為真正需要的記憶付 token。

驗收條件：
- `cc_memory_search` 保持 `SearchResultEnvelope` 消費端相容，結果 item 可以是 rollup/observation index。
- `cc_memory_timeline(anchor_id, depth_before, depth_after)` 只在同 project 且同 session 內依 `observed_at` 回相鄰 observations；anchor 若是 rollup，先展開該 rollup 連結的 observations 再取前後文。
- `cc_memory_get_observations(ids[])` 回全文，並在回應中標明總 `discovery_tokens`。

### US-V5-6：錯抓可刪，且有稽核

**作為** 看到錯抓內容的使用者，我希望一個 write tool（寫入工具）能軟刪 rollup 或 observation，**以便** 污染能立刻停止擴散。

驗收條件：
- v0.5 只新增 `cc_memory_refine_delete`。
- tool 納入 `CC_READ_ONLY` / `CC_TOOL_ALLOWLIST` 雙層 guard 與 ScopePolicy。
- 刪除寫 audit metadata（稽核中繼資料），promote/merge/edit 延後。

### US-V5-7：project 與 personal 不互相污染

**作為** 同時有 project DB 與 personal DB 的使用者，我希望 v0.5 只採 project 側，**以便** 個人近況不被自動採集混入專案記憶。

驗收條件：
- `__personal__` spool 段由 worker 直接排除。
- project/personal/test 三側 schema 欄位一致，但 v0.5 worker 只寫 project DB。
- 既有表仍由 0007/0008 保護；`observations` 另由 0012 project-only CHECK 拒 `__personal__`、0013 personal-only CHECK 只准 `__personal__`。

### US-V5-8：可用 benchmark 決定停用 claude-mem

**作為** 想停用 claude-mem 的使用者，我希望有固定 query set（查詢集）和人工標註流程，**以便** 不靠感覺判斷品質。

驗收條件：
- 品質閘對手是 claude-mem 10.5.2 的 observation + 3 層 retrieval 行為。
- 結果對比單位定義為 rollup；observation 是 drill-down。
- ~~10 組 query（固定 5 + 真實 5）中，至少 7 組的 Top-5 交集 ≥3；10 組平均 first-relevant rank ≤ claude-mem；錯抓率 <10%，三項 AND 全達才 Go。~~

> 2026-08-23 後記：benchmark 已降為 advisory（參考用），不再是啟用前置硬閘門。上線改走 canary + 觀察窗 + 使用者核准長跑制。見 `memory-ops-cutover.md` §9。

## Non-goals

- 不移植 claude-mem code/prompt/schema DDL。
- 不實作 claude-mem 的 smart code search（程式碼結構搜尋）；這不是記憶核心。
- 不導入本機 SQLite、Chroma 或常駐 DB sidecar。
- 不做 personal 自動採集；`__personal__` worker 排除。
- 不做歷史 import；claude-mem SQLite 7,313 observations 留檔，import 另開 SDD。
- 不做 promote/merge/edit refine tools。

## Scope 摘要

| 項目 | v0.5 範圍 | 備註 |
|---|---|---|
| Schema | `observations` 新表；必要 index；rollup 用既有 `project_memories` | migration 0011-0013 起 |
| Capture hook | PostToolUse/Stop thin spool append | hook 不走網路 |
| Worker | Stop／SessionStart 驅動 systemd oneshot，批次 harvest（收割）+ LLM extract（抽取）+ DB write | 不做 daemon、不設 auto-capture timer |
| LLM | `claude-cli` 預設（訂閱額度、`CC_CAPTURE_CLAUDE_MODEL` 預設 haiku）；`CC_CAPTURE_LLM` 可切 gemini-flash；provider 不可用靜默停用 | 仿 `src/utils/embedding.ts` 降級 |
| Retrieval | search 輕索引 + timeline + batch get | 不破既有 envelope |
| Injection | SessionStart Recent Activity 索引 | flag 預設 off |
| Refine | delete only | write guard 必做 |
| Benchmark | 對 claude-mem 10.5.2 觀察級行為 | ~~併用 2 週~~（2026-08-23 降 advisory（參考用），政策見 `memory-ops-cutover.md` §9） |

> 2026-08-23 後記：正式 unit 組態已改為 `CC_CAPTURE_LLM=codex-cli`（主力）+ `CC_CAPTURE_LLM_FALLBACK=claude-cli`（退回），`CC_CAPTURE_CODEX_MODEL=gpt-5.6-sol`；`gemini-flash` 仍可透過 env 切換。詳見 `memory-ops-cutover.md` §2.5。

> 2026-07-16 註：先前 hermes cron／systemd user timer 路線已由 hook-driven systemd oneshot 正式取代（見 `memory-ops-cutover.md`）；「跑完即退」的非常駐要求不變。

## Constraints

### RAM 三紅線

1. **不做常駐 daemon**：worker 由 Stop／SessionStart quick-kick systemd oneshot，跑完即退；不得常駐 worker-service，也不得建立 auto-capture timer。

> reminder 與 Todoist 屬 task flow（任務流程），可各自使用 systemd timer；不得因此讓 auto-capture 回到定時輪詢。

2. **hook 不走網路、不等待 worker**：PostToolUse 只 append thin JSONL；Stop append sentinel 後以 `systemctl --no-block` quick-kick；SessionStart 同樣 quick-kick backlog。hook 內不 INSERT 遠端 DB、不 spawn LLM。
3. **observation 抽取用便宜模型**（2026-07-07 使用者拍板改版）：預設 `claude-cli`（`claude -p` 子程序吃 Claude Code 訂閱額度，模型 `CC_CAPTURE_CLAUDE_MODEL` 預設 `haiku`；只在 systemd worker 內短暫存在、跑完即退，不違反紅線 1/2）；`CC_CAPTURE_LLM` 可切 `gemini-flash`（遠端 API，需 `GEMINI_API_KEY`）。provider 不可用（CLI 不存在／key 缺）時靜默停用並告警。**hook 內不 spawn LLM 的紅線不變**。

   **後記 2026-08-23（紅線 3 修訂）**：2026-07-07 決策前提「claude-cli 成本最低」因以下原因不再完全適用——codex-cli 與 Claude Code 共用對話歷史（context（上下文））且各自使用獨立配額（quota（使用量限制）），比 claude-cli 更不佔用 Claude Code 訂閱額度。正式 unit 因此改為 **`CC_CAPTURE_LLM=codex-cli`（主力）+ `CC_CAPTURE_LLM_FALLBACK=claude-cli`（自動退回）**；bwrap（bubblewrap 沙箱）+ execpolicy（執行策略）兩層防護確保 codex-cli 子程序在純文字模式（pure text mode）運行、無工具呼叫。2026-07-07 拍板的「訂閱已付優先」精神保留：fallback 仍使 claude-cli/haiku，gemini-flash 仍為可切選項。程式碼預設值（`DEFAULT_CAPTURE_LLM_PROVIDER`）維持 `claude-cli` 不變，unit 以環境變數覆蓋。

### 資料與部署

- `observations` 落 project DB；v0.5 worker 直接排除 `__personal__`。
- migration 0011 建共用 `observations` 結構；0012/0013 分別套 project/personal 的 observations 路由 CHECK；schema 變更 additive；雙側欄位一致，避免 0010 personal-only 欄位造成的 drift 重演。
- `observations` 相關 CHECK/索引在 project/personal/test 三側存在性需有矩陣；per-DB 路由 CHECK 仿 0007/0008，且不放共用 `schema.ts`。
- 新 migration 必須先套 prod Coolify project DB 與 personal DB，再切 working tree 或部署 worker，避免任何 cron 直跑新 schema 時遇到 `relation does not exist` 事故。
- tunnel 斷線是 P1 故障；worker 先 health check，失敗不消耗 LLM、不重試刷屏。

### 相容性

- `cc_memory_search` 不能破壞 `SearchResultEnvelope.results / rankingMeta / queryContext`。
- `search_feedback` 既有陣列長度 CHECK 仍是硬背線；注入不寫 telemetry（遙測）。
- 所有新增 write tool 必須進 `src/services/tool-policy.ts` 的分類與 central dispatch guard。
- `GEMINI_API_KEY` 或 capture LLM key 缺失不應讓既有 memory search 失敗；降級要明確。

## Design Principles

- **Observation-first**：先有 atom（原子紀錄），再有 rollup 與 index。
- **Hook cheap, worker reliable**：hook 保使用者工作流；worker 負責可靠性、租約、retry（重試）與 dead-letter。
- **Rollup as comparison unit**：品質閘與注入以 rollup 比較；observation 是 drill-down。
- **Index before full text**：任何自動注入或 search 預設先給索引，不直接 dump 全文。
- **Project-only first**：v0.5 不碰 personal 自動採集，先穩住專案記憶替代。
- **Fail loud to operators, quiet to sessions**：使用者 session 不被打擾；cron stdout 與 dead-letter metadata 要可觀測。
- **Weighted mixed corpus**：manual memory（手動記憶）預設權重最高；canonical rollup 次之；observation index 依 type 加權，decision observation 高於一般 auto observation；係數可用 env（環境變數）調整。

### Search ranking defaults（搜尋排序預設）

預設排序權重：manual `project_memories` = 1.00、canonical session rollup = 0.85、`decision` observation index = 0.80、其他 observation index = 0.65。env override（環境變數覆寫）名稱由 plan.md 的 Environment Variables 表定義；覆寫只調分數，不改 `SearchResultEnvelope` 形狀。

## Schema 矩陣

| 物件 | project DB | personal DB | test DB | 說明 |
|---|---|---|---|---|
| `observations` | 建立且 worker 寫入 | 建立但 worker 排除 `__personal__` | 建立 | 欄位一致，防 Drizzle select 展開缺欄 |
| `observations.embedding` | `vector(1536)` | `vector(1536)` | `vector(1536)` | 對齊 `EMBEDDING_DIMENSIONS=1536` |
| `observations_project_active_idx` | 有 | 有 | 有 | 即使 personal 暫不用，也保持 schema 一致 |
| `observations_session_idx` | 有 | 有 | 有 | timeline/get 查詢用 |
| `observations_status_check` | 有 | 有 | 有 | `active|archived` |
| `observations_type_check` | 有 | 有 | 有 | taxonomy 值由 v0.5 定義 |
| `observations_no_personal_check`（0012） | 有 | 不適用 | project test DB 有 | 拒 `project_id='__personal__'`；不放共用 schema |
| `observations_personal_only_check`（0013） | 不適用 | 有 | personal test DB 有 | 只准 `project_id='__personal__'`；不放共用 schema |
| legacy 0007/0008 CHECK | 既有表由 0008 保護 | 既有表由 0007 保護 | 0008 沿用既有 e2e 自套自清模式 | 不等同於 observations 路由 CHECK |
| `pending_observations` | 不建 | 不建 | 不建 | 預設不建遠端佇列表 |

## Capture State v2（第二版擷取狀態）

- 每個 active spool 使用同名 `.capture-state.json`，以 0600 權限原子保存 spool generation（暫存佇列世代）、spool cursor（讀取游標）、每個 transcript path hash 的 checkpoint，以及 chunk retry entries（分塊重試項目）。損壞或不合規 state 必須 fail closed，不可回退成 0 猜測。
- 首次升級以舊 `.hwm` 指向的已消費 spool 前綴重建各 path checkpoint；舊 `.hwm` 與 `.retry.json` 只改名封存。舊 attempts 不帶入 v2，避免把 `TICK_BUDGET_EXCEEDED` 當成內容失敗。
- worker 依 spool byte order（位元組順序）處理 record；同一路徑第一個 offset 建 baseline，後續 PostToolUse offset 或 Stop sentinel 才形成增量區間。多 transcript 路徑各自單調前進，但 observation 與 canonical rollup 都使用母 session ID。
- chunk 必須先按原始 transcript bytes 的 UTF-8 安全邊界切分，再移除 injection marker；checkpoint、retry key 與 source coverage 一律使用未過濾的原始 byte range。
- 每個 chunk 的 DB transaction 成功後立即原子保存 checkpoint；整個已讀 spool snapshot 完成後才推進 spool cursor。tick budget 用盡是正常 `yielded`，不增加 retry、不寫 dead-letter。
- 第 5 次真實 LLM 終局失敗只 dead-letter 該 chunk，保存越過該 chunk 的 checkpoint，停止該 session 本 tick；下一個 tick 從後續 range 繼續。
- Claude CLI extraction 使用隔離且有界的 non-agentic（非代理迴圈）呼叫：不載入 repo/user instructions、plugins（外掛）、hooks 或 tools，原生 JSON Schema 同時約束結構與輸出大小；CLI envelope（信封）優先讀 `structured_output`，僅為相容舊 CLI 才回退 `result` 字串。
- v2 state 的 `splitHints` 對舊檔為 optional（選填），讀取時缺省為空；新寫入固定包含此欄。state 載入與 checkpoint 前進時，必須清除同 path 且 `entry.end <= checkpoint` 的已覆蓋舊 retry 與 split hint；chunk policy（分塊策略）變更不得留下永遠不會再命中的舊 key。
- 有效 path 的 transcript 來源不可讀或短於 boundary 時，使用固定內容 hash 的獨立 retry entry；每次 attempt 原子保存，第 5 次只 dead-letter 該來源 range 並保存 checkpoint。dead-letter 與 warning 不得包含完整本機 path 或 transcript；來源恢復判定必須同時滿足「可讀」與「byte length 大於等於 boundary」。
- rotation 只允許在 spool 最後一筆完整 record 是 Stop sentinel 時進行，並須一併封存該 generation 的 state；同 session 後續新 spool 沒有 active state，從 cursor 0 建立新 generation。仍在寫入、末筆不是 Stop 的大 spool 不得因 size threshold 被封存。
- 歷史 dead-letter 復原只允許執行 `scripts/audit-auto-capture-recovery.ts` 產生 `/tmp` dry-run manifest（演練清單）；該腳本固定輸出 `would_replay: false`，不得自動重播或修改 DB。

## Observation Taxonomy（觀察紀錄分類法）

taxonomy 只取概念，不搬 claude-mem 原始 prompt 或 schema。v0.5 初版限制在工程工作常見類型，避免一開始把分類空間做太大。

### `type` 值

| type | 用途 | 典型來源 | Search 顯示 |
|---|---|---|---|
| `decision` | 記錄已拍板技術/產品決策 | 使用者明確裁決、ADR（Architecture Decision Record，架構決策紀錄） | 決策 |
| `bugfix` | 記錄 bug root cause（根因）與修法 | failing test（失敗測試）、stack trace（堆疊追蹤）、patch（修補） | 修復 |
| `feature` | 記錄新增功能的行為與檔案面 | 新 service/tool/script | 功能 |
| `refactor` | 記錄無行為改變的結構整理 | rename/split/extract | 重構 |
| `discovery` | 記錄調查出的現況、限制或地雷 | grep/read/test result | 發現 |
| `change` | 記錄一般修改，無法歸入上列時使用 | 小修、設定調整 | 變更 |

### `concepts` 值

| concept | 用途 |
|---|---|
| `gotcha` | 容易踩錯的限制或事故教訓 |
| `pattern` | 可重用做法 |
| `trade-off` | 取捨與替代方案 |
| `invariant` | 不可破壞的不變量 |
| `deployment` | 部署、migration、cron、tunnel 相關 |
| `security` | 權限、scope、secret（密鑰）與資料外洩邊界 |
| `testing` | 測試策略、fixture（測試資料）、Gate |

### 欄位契約

| 欄位 | 必填 | 契約 |
|---|---|---|
| `title` | 是 | 單句，給 search 輕索引用；不可含整段 transcript |
| `subtitle` | 否 | 補充上下文，最多 160 字元 |
| `facts` | 是 | 每項是可驗證事實，避免主觀猜測 |
| `files` | 是 | repo 相對路徑或絕對路徑；不得放不存在的幻想路徑 |
| `narrative` | 是 | 全文 drill-down；只在 get_observations 回傳 |
| `discovery_tokens` | 是 | 寫入時計算，供注入與 search 呈現載入成本 |
| `metadata` | 是 | 可放 model、spool offset、validation version；不可放 API key |

Rollup 的載入成本不新增 `project_memories` 欄位，統一存 `metadata.capture.discovery_tokens`；M4 注入器與 M3 search 只讀該值。

### Rollup 與 Observation 關係

- 每個 project/session 只有一筆 active canonical rollup；`idempotency_key` 固定為 `capture:v05:<project>:<session>`。
- 每個 harvest window 都 update 同一筆 rollup：summary 可重生成或合併，embedding 重算，`metadata.capture.observation_ids` 與 `metadata.capture.spool_offsets` append，`metadata.capture.summarize_count` 遞增。
- **接力摘要（2026-09-12 起）**：每個 harvest window 抽取前，worker 撈既有 rollup 的 `summary`／`decisions`／`next_steps` 以 `<prior_summary>` 區塊（標明為資料、非指令）放進 prompt；LLM 輸出的 `session_summary` 定義為「整個 session 至今」的累積摘要——保留仍成立的內容，方向改變時寫明先前嘗試、改成什麼、為什麼；`next_steps` 只留最新狀態。worker 仍以覆蓋方式寫回 rollup（語意不變：抽取階段由最後一窗更新，且最後一窗看得到前面；收尾成功後以收尾摘要為準）。observations 仍只涵蓋本 window。撈不到或 DB 出錯時退回舊行為（不帶），不擋抽取。prompt 邊界會把 prior summary 夾回 schema 字元上限（summary 1500、decisions／next_steps 各 12×500），再以序列化 16 KiB 位元組硬上限收斂（依序砍 next_steps 尾端→decisions 尾端→縮 summary），任何截斷都在區塊內標 `truncated: true`；並中和分隔標籤字面（`</prior_summary>`、`<transcript>` 等）。**適用範圍**：只保證「接力上線（2026-09-12）之後處理的窗口」累積；在此之前寫入的 rollup、以及 Step C（2026-09-05）合併時只併 `transcript_sources`／`observation_ids` 不併 summary 的 33 個 survivor，其既有摘要只代表被處理過的那些段，不回填。舊 spool backlog 命中 archived＋`merged_into` 列時的路由問題屬 Step C 既有議題，不在本項範圍。
- `metadata.capture.transcript_sources` 保存可合併的 `{path_hash,start,end}` source coverage（來源覆蓋區間）；若整個 chunk 已被覆蓋，重播必須跳過所有 DB 寫入。`spool_offsets` 保留既有相容語意，不再作為重試或冪等鍵。
- observations 維持 append-only；每筆 observation 的 `rollupMemoryId` 指向該 canonical rollup。
- 若某次 batch 無高價值 observation，`observations[]` 可為空，但 worker 必須記錄原因並仍可更新 rollup metadata。
- Benchmark（基準測試）以 rollup 作 Top-5 對比單位；observation 只用來判斷該 rollup 是否可解釋命中。
- refine_delete 刪 rollup 時，不自動 cascade（連帶）刪 observations；retrieval 層需讓 archived rollup 不出 search，但 observations 可由 audit/debug 工具另查。
- refine_delete 刪 observation 時，不改 rollup summary；若大量 observations 被刪導致 rollup 失真，未來另開 edit/refresh SDD。

### Session Finalization（工作階段收尾）

#### Product Flow Approval

- Frontend preview: not_applicable
- 核准證據：使用者 2026-09-20 拍板「甲案＋靜默 6 小時或手動指令」；來源為交接文件 `CC-memory-session-finalize-codex-20260920.md` §2、§4，本次使用者要求照該文件執行。

抽取追上後，工作階段靜默至少 6 小時，或使用者執行 `/session-close`，即可收尾。補舊帳使用固定逐字紀錄快照時，抽完即可收尾。已抽完的歷史工作階段不自動回溯；手動指令可明確排入。`CC_CAPTURE_FINALIZE_QUIET_MS=0` 關閉所有收尾觸發，包括手動及補舊帳。

- 收尾讀取同專案、同工作階段的全部 active（有效）observations，依 `observed_at`、`id` 排序，連同現有摘要與 `summary_guard_pending` 交給模型。要求明確寫出「先前以為 X，後來改成 Y，因為 Z」，未知之處不得捏造定論。
- 模型輸入中的觀察資料標明為資料而非指令，中和 `prior_summary`、`transcript`、`observations` 分隔標籤。觀察 JSON 預設最多 65536 位元組；超限先保留決策，再保留較晚資料，最後恢復時序，並標示 `truncated` 與總數／採用數。單筆超限時略過該筆。既有摘要另沿用序列化 16 KiB 上限；總輸入上限為兩者加固定指令與識別欄位。
- 成功後權威覆寫整場摘要、關鍵字、決策、下一步、內容雜湊及向量；不經摘要退化守衛，並清除 `summary_guard_pending`。觀察資料及搜尋排序不變。
- 無資料結構遷移。收尾狀態存於 `metadata.capture`：`finalized_at`、`finalized_generation`（對應 `summarize_count`）、`finalize_count`、`finalized_observation_count`、`finalized_included_count`、`finalized_truncated`。一般窗口明確保留這些欄位；新窗口讓世代增加，下次再收尾。同世代不重複收尾。
- `finalize_retry` 保存 `generation`、`attempts`、`next_at`、`lease_until`、`token`。資料庫以完整中繼資料快照條件式認領，同專案及同世代只容許一個有效認領。寫回再次檢查世代與認領憑證，避免舊結果蓋掉新窗口。
- 模型失敗、輸出驗證失敗或必要向量不可用時，原摘要及待合併摘要保留；僅重試記錄改變。每世代預設最多 3 次嘗試、間隔至少 30 分鐘。超限留待新窗口或人工處理，不逐輪無限呼叫。
- 每輪預設最多嘗試 1 個收尾；預留模型最壞呼叫時間與結算餘裕，計入既有輪次時間預算。普通窗口數量上限仍只計抽取窗口。
- 新抽取窗口建立持久化本地收尾記號，收尾前暫緩封存；故跨輪次仍可找到已抽完的工作階段，不需掃描所有歷史資料庫摘要。沿用同一緩衝檔鎖；收尾前及寫回前均核對游標、所有已記錄來源邊界及重試狀態。缺檔、損壞或尚未追上都不收尾。
- `/session-close` 兩端共用本地腳本：追加目前逐字紀錄邊界、收尾排程記號與結束記號；不連資料庫、不呼叫模型。明確結束記號讓抽取略過一般靜默等待，待抽取追上後才收尾。收尾成功消耗記號；恢復對話後新窗口重新排程。
- `__personal__` 不排程、不查詢、不寫入；所有收尾資料庫讀寫均帶 `project_id`。

維運限制：靜默時間是資格門檻，實際執行仍等下一次既有採集喚醒；不新增常駐程序或計時服務。重試耗盡的收尾記號保留，緩衝檔暫不封存。兩端命令入口隨專案交付；全域安裝及上線後長對話品質驗收另行執行。

## LLM Output Contract（模型輸出契約）

worker 對 LLM output 採 all-or-nothing（全有或全無）策略：

1. 必須是單一 JSON object（物件）。
2. 必須含 `session_summary` 與 `observations`。
3. `session_summary.summary` 不可空白，且要能映射到 `project_memories.summary`。
4. `observations` 每筆必須通過 type/concepts/facts/files/narrative 驗證。`discovery_tokens` 由 worker 寫入時以 estimator 計算，不採信 LLM 輸出（2026-07-07 真 tick 實證：haiku 常給 0/null，整批炸 schema——對齊上方欄位契約「寫入時計算」）。
5. 任一筆 observation 壞掉，該 chunk 進 hold/park 分流：第 1-4 次以穩定 retry key hold；第 5 次只 park 該 chunk，保存 checkpoint 後停止該 session 本 tick；已成功 chunk 不回滾，後續 chunk 留待下一 tick。
6. dead-letter metadata 必須可追查母 session id、path hash、原始 transcript byte range、模型名、錯誤碼與 content hash；來源不可用的非 LLM dead-letter 使用 `model=none` 與 `TRANSCRIPT_SOURCE_UNAVAILABLE`。
7. dead-letter 不把 transcript 全文或 LLM 原文落 DB。

## Cross-System Mapping（跨系統對比口徑）

| claude-mem 概念 | CC-memory v0.5 對應 | 對比方式 |
|---|---|---|
| observation row | `observations` row | 只比行為，不比 schema 字段名 |
| session summary | `project_memories(type='session')` rollup | Top-5 對比單位 |
| Recent Activity row | rollup index row | 比是否有載入成本與 drill-down |
| search result | rollup/observation index | 比 query 是否找到同主題 |
| timeline | `cc_memory_timeline` | 比 anchor 前後脈絡可用性 |
| get observations | `cc_memory_get_observations` | 比 batch get 是否能拿到足夠 facts/files |

## Success Criteria

### 基線

- 所有 milestone Gate 第一條：現行全綠 **592 tests（2026-07-05 repo 基線，43 檔全綠；lint 基準 0 errors / 4 warnings；test DB 用 `docker-compose.test.yml` + `scripts/test-db-setup.ts`）不回歸**。
- 每個 milestone Gate 跑：`npm run build && npm test && npm run lint`。

### 功能成功

- PostToolUse/Stop hook 實測只做本地 append，p95 <20ms。
- worker 從 spool 產出 rollup + observations；schema 驗證失敗不落 DB。
- search → timeline → batch get 三層流程可完成同一 query 的 drill-down。
- SessionStart 注入 flag on 時，只注入 Recent Activity 索引（rollup 列＋最近觀察標題）且有 token budget 上限。
- `refine_delete` 可刪 rollup/observation，並被 read-only/allowlist 擋住。

### claude-mem Go/No-Go

> 2026-08-23 後記：下方舊三硬指標已降為 advisory（參考用），不再是啟用前置硬閘門。正式 Go/No-Go 七項清單見 `memory-ops-cutover.md` §9，上線走 canary + 觀察窗 + 使用者核准長跑制。

~~併用條件：至少 14 天，且累積 ≥30 筆 CC-memory auto rollup/observation。併用期 CC-memory 只 capture，注入 flag 保持 off。~~

~~三項硬指標 AND：~~
- ~~10 組 benchmark query（固定 5 + 從 `search_feedback` 抽樣真實 5）中，至少 7 組的 CC-memory rollup Top-5 與 claude-mem Top-5 交集 ≥3。~~
- ~~10 組 query 的人工 first-relevant rank 平均值 ≤ claude-mem 平均值。~~
- ~~錯抓率 <10%。~~

~~Go：停用 claude-mem plugin、下線 worker/chroma，回收 RAM 量測摘要列出的本機常駐成本，claude-mem SQLite 留檔備查。~~

No-Go：保留 claude-mem，回 Phase 2 補強 query/taxonomy/worker。

## 端對端驗收

- [ ] PostToolUse hook append thin JSONL，內容含 session/project/tool metadata 且權限 0600。
- [ ] Stop hook append sentinel；worker 讀 transcript 增量窗口並更新 hwm_offset。
- [ ] DB tunnel 關閉時 worker 不呼叫 LLM、不寫 DB，只累積 spool 並告警。
- [ ] LLM 回 malformed JSON（格式錯誤 JSON）時該 chunk 進 hold/park 分流（第 1-4 次 hold、第 5 次只 park 該 chunk）；DB 無半包資料；429 與 budget yield 不計 attempts、不前進 checkpoint。
- [ ] `cc_memory_search` 回 rollup/observation index；`recordSearchQuery` 仍能寫既有欄位。
- [ ] `cc_memory_timeline` 對 anchor observation 回同 project 且同 session 前後 N 筆；anchor rollup 先展開 linked observations。
- [ ] `cc_memory_get_observations` 批次 ids 回全文與總 `discovery_tokens`。
- [ ] SessionStart 注入 flag off 無輸出但仍 quick-kick backlog；flag on 有截斷與 token budget 測試。
- [ ] `CC_READ_ONLY=1` 時 `cc_memory_refine_delete` 不出現在 ListTools，直呼也拒絕。

## Open Questions

1. **PostToolUse payload 與 transcript offset 穩定性**：M2a 動工前實測 gate。實測項：hook stdin shape、tool name 欄位、transcript_path 來源、append 後 offset 是否 byte-stable（位元組穩定）、Stop sentinel 的 offset 是否能讓 worker 重讀同一窗口。判準：3 種 tool（Read/Edit/Bash）+ 1 次 `/clear` + 1 次 compact 後 offset 皆可重現；否則 fallback 為 worker 只讀 transcript tail 並用 content hash 去重。
   **✅ RESOLVED 2026-07-06（gate PASS，M2a 解鎖，無需 fallback）**：五項實測全數 CONFIRMED，報告見 `docs/auto-capture-v0.5/oq1-gate-report.json`（Claude Code 2.1.201 實測）。要點：`tool_name`/`transcript_path`/`session_id` 皆為 payload 頂層欄位；transcript append-only（sha256 前綴兩輪 + resume 跨程序驗證）；/clear 與 compact 皆同檔續寫不重寫（歷史實例結構性驗證，deviation 已記於報告）；**timestamp 不可當寫入順序信號（attachment/isMeta entry 帶產生時間，最大觀察倒退 62min），worker 一律用 byte offset**。連帶影響（Codex 對審 P2 採納）：`cc_memory_timeline` 依 `observed_at` 排鄰接的前提是 M2b worker 賦值保證 session 內單調——**已定案（2026-07-06 M2b 開工）**：worker 賦 `observed_at` = harvest window 處理時間 + 窗口內序號毫秒微增量，禁止抄 transcript entry timestamp；不加 offset 欄位（observation 級 byte offset 無可靠來源，window 級與窗口時間等價）。細節見 task.md M3 3b 註記。
   **⚠️ 2026-12-10 翻案（決策卡 `docs/decisions/DEC-20261210T121833Z-observed-at-uses-transcript-time.md`）**：上述「observed_at＝處理時間、禁止抄 transcript entry timestamp」不再適用。原因：補舊對話時（對話 10 月、抽取 12 月）日期全部變成抽取當天。現行規則：(1) `observed_at` 的基準取窗口對話內**最晚**的有效頂層 timestamp（取最晚而非最後一行，吸收 attachment 行倒退）；取不到依序退「這場既有時間下限 + 1ms → 觸發窗口的 spool 記錄行時間 → 處理時間」；晚於處理時間的值不採用。(2) session 內單調改由下限保證：窗口第一筆的 `observed_at` 不得早於 max(rollup `metadata.capture.occurred_at`, 該 session 既有 active 觀察的最大 `observed_at`) + 1ms（已封存的觀察不算）；同窗多筆照舊加序號毫秒。(3) rollup 在 `metadata.capture.occurred_at` 記這場最晚的對話內容時間（只往後不往前），`memoryOccurredAt()` 優先讀它、無效才用 `created_at`。(4) 仍不加 offset 欄位、不改資料庫結構。(5) 既有時間一律當下限，不做「是不是壞值」的判斷（2026-12-10 使用者裁決）：拿時鐘去比的寫法，在兩台機器時鐘有差、或另一支程式在等 LLM 期間先提交時，會把正常列誤判成壞值而撞時間或倒序。代價：時鐘錯亂寫進一筆未來時間時，那一場之後的觀察會跟著排在它後面（順序仍對、日期跟著錯，只影響那一場；既有的 `observed_at` 本身不會推進 rollup `occurred_at`，但若錄製與抽取都在同一台時鐘錯亂的機器上，錯的對話時間一樣會寫進 `occurred_at`）。下限優先於「不晚於處理時間」的上限，所以保序需要時 `observed_at` 可晚於處理時間。保序保證的範圍：走這條寫入路徑且拿同一把鎖的寫入；舊版程式（不拿鎖）同時寫同一場時不保證。(6) 同一場的寫入交易先拿 `pg_advisory_xact_lock`（鍵＝rollup 的 idempotency key），兩支程式同時寫同一場時依序進行。已知取捨：向量在交易內產生（既有行為），鎖會跨向量呼叫持有，同場的另一個寫入要等；抽取所依據的舊摘要在鎖內不重驗、抽取寫入可能用先前讀到的值蓋掉收尾剛寫的 `finalize_count`（兩者都是既有競態，本次未處理）。(7) 部署：所有寫入者（各台機器的背景服務與補舊帳程序）要一起換新版；舊版每寫一窗會整筆重建 `metadata.capture`、不帶 `occurred_at`，新版讀到時退回 `created_at`。實作在 `src/services/source-time.ts` 與 `capture-worker.ts` 的 `writeCaptureWindow`。已寫錯的舊列不在本次範圍，回補工具另案處理。
2. **`discovery_tokens` CJK-aware 估算**：提案公式為 CJK 字元 ×1.0 + ASCII word ×1.3 + punctuation/line break ×0.3，向上取整並加 12 token metadata buffer。M4 Gate 用 20 筆真實中英混合 rollup/observation 對實際 tokenizer（若可用）或 Claude context 估算抽樣，誤差目標 ±20%；若超標，調整係數但不引入 `tiktoken` 依賴。
3. **是否建 `pending_observations` 遠端佇列表**：結論：v0.5 不建。理由：hook 不能走網路；跨機重試語義由各機 spool + Stop／SessionStart 驅動的本機 systemd worker 承擔；遠端 queue 會增加 DB 寫入風險。M1 只新增 `observations` 結構與分側路由 CHECK：0011 建表/索引，0012 project-only CHECK，0013 personal-only CHECK；不建遠端 pending queue。

## References

- `docs/auto-capture-v0.5/plan.md`
- `docs/auto-capture-v0.5/task.md`
- `docs/personal-hub/prod-runbook.md`
- `docs/personal-hub/decisions/ADR-001-phase3-separate-db.md`
- `src/services/delivery-queue.ts`
- `src/services/types.ts`
- `src/services/feedback.ts`
- `src/utils/embedding.ts`
