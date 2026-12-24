# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

<!-- cc-memory: project="CC-memory" -->

## 溝通規則（hard reminder，違反立刻 self-correct）

本 repo 強制執行 `~/.claude/rules/communication-style.md`（全域規則）：

- **英文技術名詞／縮寫／術語第一次出現**（chat reply、commit message、PR description、docs、code 周邊解釋文字）**必須立即在括號內附簡短繁中註解**。
- 常見字（repo / commit / hook / agent / push / migration / superuser / implication / schema）也照辦，不要因為「太常見」省略。
- Identifier（程式碼／檔案路徑／指令名稱）本身不加註，只在周邊解釋文字加註。
- 同段同詞不重複加註；精簡 ≠ 失真，註解不能改變條件、限制、風險、責任邊界。

例：`implication (含義／連帶影響)`、`superuser (超級使用者)`、`pgvector (向量擴充模組)`、`push mode (推送模式)`、`per-DB CHECK constraint (每資料庫範圍的檢查約束)`、`drift gate (漂移檢查關卡)`、`fresh schema (全新結構)`。

**Self-correct policy**：發現任一回覆漏註，下一則回覆**前 3 行內**先承認並補註，不要假裝沒事繼續。

## Project Overview

CC-memory 是一個 Claude Code 專案記憶同步系統，透過 MCP (Model Context Protocol) 協議提供跨裝置的專案記憶管理功能。系統使用 Drizzle ORM 連接 PostgreSQL（Coolify 部署，本機經 SSH tunnel 連線；2026-07-01 自 Zeabur 遷移完成），支援關鍵字／語義／混合搜尋和專案隔離。文件導覽入口：`docs/INDEX.md`。

## Build Commands

```bash
npm run build              # 編譯 TypeScript 到 build/ 目錄
npm run dev                # Watch 模式編譯
npm start                  # 啟動 MCP server
npm test                   # 執行 vitest 測試
npm run test:ci            # vitest run 單次執行，CI 用
npm run typecheck          # tsc --noEmit 型別檢查
npm run lint               # ESLint 檢查 src/ scripts/ tests/
npm run clean              # 清除 build/ 目錄
npm run decisions:validate # 決策卡格式驗證
```

## Architecture

### MCP Server (src/index.ts)
主要進入點，實作 21 個 MCP 工具：

Memory（9）：
- `cc_memory_save` - 儲存記憶（summary, keywords, decisions, nextSteps）
- `cc_memory_search` - 關鍵字／語義／混合搜尋（省略 selector = 全專案搜尋，刻意 feature）
- `cc_memory_list` - 列出專案記憶（分頁支援）
- `cc_memory_get` - 取得單一記憶
- `cc_memory_stats` - 取得專案統計
- `cc_memory_delete` - 刪除記憶（軟刪除）
- `cc_memory_timeline` - 時間軸瀏覽觀察記錄
- `cc_memory_get_observations` - 按 ID 批次取觀察
- `cc_memory_refine_delete` - 精修刪除觀察

Task（6）：
- `cc_task_create` - 建立任務
- `cc_task_list` - 列出任務（status 過濾、分頁）
- `cc_task_update` - 更新任務（optimistic locking，需 expected_status）
- `cc_task_stats` - 任務統計 JSON（today/overdue/open/in_progress/completed_recently，日界 Asia/Taipei）
- `cc_task_set_reminder` - 設定提醒（remind_at 觸發時點 + 可選 recurrence；Personal-Hub Phase 1）
- `cc_task_snooze` - 暫緩提醒到 snooze_until（Personal-Hub Phase 1）

> 備注：`cc_task_snooze` 功能上屬 Task 群組，但在 `src/index.ts` 的物理位置鄰近 `cc_reminders_due`（消除 6+1 vs 5+2 計數歧義）。

Reminder（1）：
- `cc_reminders_due` - 撈 + 認領到期提醒（poller 入口；會寫 reminder_log，read-only mode 下歸寫入類拒）

Todoist（5，需 `TODOIST_API_TOKEN` ∧ forced personal）：
- `cc_todoist_add` / `cc_todoist_projects` / `cc_todoist_list` / `cc_todoist_complete` / `cc_todoist_completed`

> 除 `cc_memory_search` 外，所有工具皆 fail-fast：必須帶 `project_id` 或 `project_path`（MCP server 的 cwd 非 client cwd，無法可靠解析）。ScopePolicy（`src/services/scope-policy.ts`）統一決策 forced-mode / project-mode deny。

### Database Layer (src/db/)
- `schema.ts` - Drizzle schema 定義（projectMemories 表）
- `client.ts` - 資料庫連線設定

### Tools (src/tools/)
- `save.ts` - 儲存記憶
- `search.ts` - 搜尋記憶
- `list.ts` - 列出記憶
- `get.ts` - 取得記憶
- `delete.ts` - 刪除記憶
- `stats.ts` - 統計資訊
- `index.ts` - 匯出所有工具

### Utils (src/utils/)
- `project-id.ts` - 專案 ID 偵測（從 CLAUDE.md 標記或目錄名稱）

### Skills (skills/)
- `save-memory.md` - `/save-memory` 指令，分析對話並儲存記憶
- `load-memory.md` - `/load-memory` 指令，載入專案記憶上下文
- `session-close/SKILL.md` - `/session-close` 指令，先檢查本 session 待辦、有就列提醒問要不要關（`/session-close 關` 跳過檢查；Codex 端入口為 `$session-close`），確認後寫 Claude Code／Codex 共用的本地結束記號，背景抽取追上後收尾

### Hooks (hooks/)
- `session-end.json` - Session 結束提醒儲存記憶
- `session-start.json` - Session 開始載入記憶（預設關閉）
- `session-start-inject.sh` - SessionStart 注入最近幾場對話的摘要索引（開關 `CC_MEMORY_INJECT_RECENT`）
- `user-prompt-search-inject.sh` - UserPromptSubmit（使用者送出訊息時）：每個 session 的第一則訊息自動搜一次本專案記憶，注入前 5 筆索引（開關 `CC_MEMORY_INJECT_PROMPT_SEARCH`，預設關；需另在 `~/.claude/settings.json` 的 hooks 登記）

## Environment Variables

必要環境變數：
- `DATABASE_URL` - PostgreSQL 連線字串

可選環境變數：
- `DATABASE_URL_PERSONAL` - 獨立 personal DB 連線（Phase 3 v0.4；見 `docs/personal-hub/decisions/ADR-001-phase3-separate-db.md`）。forced personal instance **必填**；非 forced personal instance 偵測到 → warn + 拒絕載入該 URL（不 exit）
- `GEMINI_API_KEY` - 啟用語義搜尋 embedding（未設則自動降級 keyword-only）
- `CC_MEMORY_PROJECT_ID` - resolveProjectId 的 fallback layer（server 不知道自己在哪時用）
- `CC_FORCE_PROJECT_ID` - forced-mode：此 instance 鎖定單一 namespace（如 `__personal__`），所有工具強制 scope、拒絕跨 project；與 `CC_MEMORY_PROJECT_ID` 互斥（同設啟動 fail）。**設 `__personal__` 時必須同設 `DATABASE_URL_PERSONAL`**（缺則啟動 throw）
- `TODOIST_API_TOKEN` - 啟用 cc_todoist_* 工具（需同時 forced personal）
- `CC_READ_ONLY` - read-only mode（Phase 2）：寫入類 tool 在 ListTools 隱藏 + handler 拒絕（雙層 enforce）。給 `/hi` 注入等只讀消費端
- `CC_TOOL_ALLOWLIST` - 逗號分隔 tool 白名單（Phase 2）：只露/允許集合內 tool（含 read）；集合外兩層皆拒
- `CC_SEARCH_FEEDBACK` - search telemetry 開關（Phase 2，預設 on）：`off`/`0`/`false` 關閉 `cc_memory_search` 的 `search_feedback` 寫入

### v0.5 auto-capture / 告警（worker 與 hooks 端，非 MCP server 本體）

- `CC_CAPTURE_LLM` - capture worker 使用的 LLM provider（預設 `claude-cli`；正式 unit 設為 `codex-cli`；可切 `gemini-flash`）
- `CC_CAPTURE_LLM_FALLBACK` - 主 provider 失敗時的 fallback（退回）provider；正式 unit 設為 `claude-cli`
- `CC_CAPTURE_CODEX_MODEL` - codex-cli provider 的模型字串（預設 `gpt-5.6-sol`；正式 unit 2026-09-12 起設 `gpt-5.6-luna`）
- `CC_CAPTURE_CODEX_REASONING_EFFORT` - codex-cli provider 的 reasoning effort（推理強度；`minimal|low|medium|high|xhigh|max`）。沙箱讀不到 `~/.codex/config.toml`，這個值由沙箱在拋棄式 CODEX_HOME 自己寫的 config.toml（設定檔）帶進去（2026-12-25 起，不再用已標 deprecated（棄用）的 `-c`），未設則用 codex 內建預設；值非法時 provider 整個 disabled（走 fallback）。注意 `minimal` 是合法設定值，但 `gpt-5.6-luna` 不接受（API 回 "'minimal' is not supported with the 'gpt-5.6-luna' model"，每次呼叫都會失敗走 fallback）。正式 unit 2026-09-12 起設 `high`
- `CC_CAPTURE_CODEX_TIMEOUT_MS` - codex-cli provider 的 timeout（逾時）毫秒數（正式 unit：90000）
- `CC_CAPTURE_MAX_WINDOWS_PER_TICK` - worker 每 tick（執行輪次）最多開幾個 LLM 抽取窗口（正式 unit：1）
- `CC_CAPTURE_CLAUDE_MODEL` - claude-cli provider 的模型（預設 `haiku`）
- `CC_CAPTURE_CLAUDE_TIMEOUT_MS` - claude-cli provider 的 timeout（逾時）毫秒數
- `CC_CAPTURE_CLAUDE_EFFORT` - claude-cli provider 的 `--effort`（推理強度；`low|medium|high|xhigh|max`，預設 `low`）。值非法時 provider 整個 disabled。2026-09-16 起補舊帳 runner 設 `medium`（搭配 `claude-sonnet-4-6`）
- `CC_CAPTURE_GEMINI_TIMEOUT_MS` - gemini-flash provider 的 timeout（逾時）毫秒數
- `CC_MEMORY_SPOOL_DIR` - spool（本地緩衝）根目錄（預設 `~/.cache/cc-memory/spool`）
- `CC_MEMORY_SPOOL_MAX_MB` - spool 總大小上限（MB）；超過停止 capture 並告警
- `CC_CAPTURE_MAX_WINDOW_BYTES` - transcript（對話紀錄）窗口位元組上限；未設時 claude-cli provider 預設 32 KiB、其他 provider 256 KiB。只算 transcript bytes，不含 2026-09-12 起附帶的 `<prior_summary>`（序列化後硬上限 16 KiB，超過會截斷並標 `truncated`），不可拿它當單次呼叫總量上限
- `CC_CAPTURE_MAX_SESSIONS_PER_TICK` - worker 每次 tick（執行輪次）最多處理幾個 session
- `CC_CAPTURE_RETRY_MIN_INTERVAL_MS` - 同一 terminal retry 的最短間隔毫秒（正式環境預設 1800000，不得用 0 加速 backlog）
- `CC_CAPTURE_FRESH_WINDOW_MS` - fresh-first（新鮮優先）窗口毫秒（預設 259200000＝72 小時；2026-09-04 起）：spool 檔在窗口內有動的 session 先處理、新到舊；其餘依路徑輪流（round-robin cursor 只在這層推進）。設 `0` 回到純路徑輪流
- `CC_CAPTURE_QUIET_PERIOD_MS` - quiet period（靜默期）毫秒（預設 `0`＝關閉；正式 unit 2026-09-12 起設 7200000＝2 小時）：spool 檔在這段時間內還有動的 session 視為「還在聊」，本 tick 整個略過、不動 cursor；等它安靜後才抓，讓窗口塞滿（邊聊邊抓平均只有 39 KB／窗），LLM 呼叫次數降 3–5 倍。代價：記憶延遲＝靜默期
- `CC_CAPTURE_FINALIZE_QUIET_MS` - 工作階段收尾靜默門檻，預設 `21600000`（6 小時）；`0` 關閉所有收尾。明確結束記號或固定快照補舊帳抽完可略過靜默門檻，仍需下一次採集喚醒。2026-10-21 起：對話檔在最後一筆 hook 記錄之後多出的尾段（收尾回覆在 Stop hook 之後才落檔）與已被清掉的對話檔都不再阻擋收尾，只拿對話檔修改時間計入靜默期；spool 已 sealed／搬走的收尾標記視為孤兒直接刪除（`session-finalize: orphaned`），不再每輪計入 failed。2026-10-25 起：spool 還沒有狀態檔（還沒被採集過）時印 `session-finalize: waiting`、不算失敗；收尾狀態行除了 `failed` 都不影響告警健康判定
- `CC_CAPTURE_FINALIZE_MAX_PER_TICK` - 每輪最多收尾嘗試，預設 `1`
- `CC_CAPTURE_FINALIZE_INPUT_BYTES` - 觀察資料 JSON 位元組上限，預設 `65536`；既有摘要另沿用 16 KiB 上限
- `CC_CAPTURE_FINALIZE_MAX_ATTEMPTS` - 每抽取世代最多收尾嘗試，預設 `3`
- `CC_CAPTURE_FINALIZE_RETRY_MS` - 收尾重試最短間隔，預設 `1800000`（30 分鐘）
- `CC_CAPTURE_SUMMARY_GUARD` - summary degradation guard（摘要退化守衛）開關（預設 on）：`off`/`0`/`false` 關閉。啟用時，若新窗口的 session_summary 長度低於先前累積摘要的 40%（且先前摘要 ≥ 200 字元），視為退化並保留舊摘要（observations 照常寫入），在 rollup metadata 的 `summary_guard_kept` 計數器遞增，輸出 info 行；被擋下的 {summary, decisions, next_steps} 暫存於 `summary_guard_pending`，下一窗隨 `<prior_summary>` 交給 LLM 併入累積摘要，正常覆寫成功後清除
- `CC_MEMORY_SPOOL_LOCK_STALE_MS` - spool 檔案鎖過期毫秒數
- `CC_MEMORY_TRANSCRIPT_SNAPSHOT_DIR` - 只供離線 archive/drain 讀取固定 transcript snapshot；live supervisor 會主動移除，避免誤讀封存資料
- `CC_MEMORY_ALERT_BOT_TOKEN` - Telegram 告警 bot token
- `CC_MEMORY_ALERT_CHAT_ID` - Telegram 告警 chat id
- `CC_MEMORY_ALERT_API_BASE` - Telegram API base URL（可選，覆蓋預設）
- `CC_MEMORY_REQUIRE_ALERTS` - 設為 `1` 時告警設定是 supervisor hard gate；正式 auto-capture unit 固定啟用
- `CC_MEMORY_EMBEDDING_EXPECTED` - supervisor 成功載入 Gemini key、或 `EMBEDDING_PROVIDER=local` 時自動設為 `1`；embedding 失敗會讓 tick 不健康並告警
- `CC_MEMORY_INJECT_TOKEN_BUDGET` - SessionStart（工作階段啟動）注入的 token budget（語彙預算，估算值，預設 3000）。量實際注入的整段文字（含標頭與觀察標題）；預設最多 10 列、每列摘要 300 字元，後面再附本專案最近 30 筆 active observation 的標題（時間／類型／標題，單筆最多 80 字元）；active observation 少於 10 筆的短對話不列（整個專案都沒有達標的才退回不過濾）；超過預算先丟最舊的觀察標題，標題丟光仍超過才丟最舊列（留到 3 列），再縮摘要到 120 字元，仍超過就繼續丟最舊列
- `CC_MEMORY_INJECT_RECENT` - SessionStart Recent Activity 注入開關（預設 off）
- `CC_MEMORY_INJECT_PROMPT_SEARCH` - 首則訊息自動搜尋開關（預設 off；`on` 才啟用）：每個 session 第一則可搜的訊息（非 slash command、非背景通知、至少 6 個字元）拿去搜本專案記憶，把前 5 筆索引注入給模型。唯讀連線、不寫 `search_feedback`；向量固定走本機 `127.0.0.1:8790`（訊息內容不送第三方；搜尋字詞會經 SSH tunnel 送到自己的專案資料庫，與 `cc_memory_search` 相同；本機向量服務沒開時自動降級 keyword）；只在 git repo 內生效。回復＝刪這一行
- `CC_MEMORY_PROMPT_SEARCH_MODE` - 首則訊息自動搜尋的模式：`hybrid`（預設）或 `keyword`；其他值當預設。2026-12-05 實測冷啟動全程 hybrid 約 3.5 秒、keyword 約 2 秒（只有第一則訊息會等，第二則起約 0.006 秒）
- `CC_MEMORY_PROMPT_SEARCH_TIMEOUT_SEC` - 首則訊息自動搜尋的總時間上限秒數（預設 5；1–99 的整數，其餘退回預設）；逾時就放棄、訊息照常送出，同一個 session 不重試
- `CC_MEMORY_PROMPT_SEARCH_STATE_DIR` - 「這個 session 已搜過」記號檔目錄（預設 `~/.cache/cc-memory/prompt-search`；只收絕對路徑，其餘退回預設；一場對話一個 `<session id>.claimed` 空檔，超過 30 天自動清，只清 `.claimed` 結尾的檔）
- `CC_MEMORY_INCLUDE_OBSERVATIONS` - search 是否包含 observations（觀察記錄，預設 on）
- `CC_MEMORY_WEIGHT_MANUAL` - search ranking（搜尋排序）source weight（來源權重）：manual 記憶（預設 `1.00`）；parse 失敗用預設
- `CC_MEMORY_WEIGHT_ROLLUP` - search ranking source weight：rollup 摘要（預設 `0.85`）；parse 失敗用預設
- `CC_MEMORY_WEIGHT_OBSERVATION_DECISION` - search ranking source weight：decision observation（預設 `0.80`）；parse 失敗用預設
- `CC_MEMORY_WEIGHT_OBSERVATION_AUTO` - search ranking source weight：auto observation（預設 `0.65`）；parse 失敗用預設
- `CC_MEMORY_WEIGHT_SESSION_RECENCY_MIN` - 同 session 內 observation 的時序加權（session recency weighting）最低乘數（預設 `0.90`）：最早 observation 得此乘數、最晚得 `1.0`、中間線性內插（dense-rank）；設 `1.0` 關閉；parse 失敗用預設。啟用時每來源超額撈取（over-sample）×3（超額部分上限 100，不低於原 limit）
- `CC_MEMORY_WEIGHT_ROLLUP_SESSION_FLOOR` - rollup 的加權分數下限保護（rollup session floor）：同 session 的 rollup 不低於該 session 內最高 observation 加權分數（預設 `1`＝啟用）；設 `0` 關閉；parse 失敗用預設。啟用時每來源超額撈取（over-sample）×3（超額部分上限 100，不低於原 limit）
- `CC_MEMORY_SEARCH_OBSERVATION_RESERVE` - 搜尋前 limit 名保留給 observation 的比例（observation reserve，觀察名額；預設 `0.4`＝limit 10 時至少 4 筆觀察，候選裡有那麼多才算）：rollup 權重＋rollup floor 會讓前幾名全是摘要、事實所在的觀察被擠掉（2026-10-25 盲測 Q4／Q8 根因）；名額不足時由 limit 內排名最低的非觀察項目讓位、補進 limit 外排名最高的觀察。設 `0`、負數或 `Infinity` 關閉；大於 1 夾成 `1`；parse 失敗用預設
- `CC_MEMORY_CAPTURE_CHILD` - 遞迴採集斷路器：worker spawn 的子程序設為 1，hooks（掛鉤）偵測到即 exit 0
- `CC_CAPTURE_TICK_BUDGET_MS` - worker 每 tick（執行輪次）的時間預算毫秒（預設 240000；0=停用；預算耗盡則不開新窗優雅收尾）
- `CC_DB_CONNECT_TIMEOUT_SEC` - auto-capture worker 連 PostgreSQL 的 connect timeout（連線逾時）秒數（預設 2）。高並行 drain 共用同一條 SSH tunnel（SSH 通道）時 2 秒太短（2026-09-20 實測 10 支 6 小時內 32 次 CONNECT_TIMEOUT），補舊帳 runner 設 15；必須是純十進位正整數字串，其餘一律退回預設 2——截斷型打錯字（`15seconds`、`2.5`）不會被吃成 15／2，非十進位寫法（`1e3`、`0x10`）也不接受；上限 2147483 秒（再大會被 Node 計時器折成 1 毫秒反而立刻逾時），超過同樣退回 2
- `EMBEDDING_MODEL` - embedding（嵌入向量）模型名稱（預設 `gemini-embedding-001`）
- `EMBEDDING_DIMENSIONS` - embedding 向量維度（預設 1536）
- `EMBEDDING_PROVIDER` - embedding provider（提供者；`gemini`|`local`，預設 `gemini`）。`local` 改用本機 bge-m3 embed-service（embed-service/server.py 需先啟動），讀寫 `embedding_bge_m3` 欄（1024 維，需先套 migration 0014）；此模式下 `EMBEDDING_MODEL`/`EMBEDDING_DIMENSIONS`/`GEMINI_API_KEY` 對 embedding 不生效
- `EMBEDDING_LOCAL_URL` - embed-service URL（預設 `http://127.0.0.1:8790`）
- `EMBEDDING_LOCAL_TIMEOUT_MS` - embed-service 請求逾時毫秒（預設 30000；非正整數退回預設）
- `CC_BACKUP_TARGET` - 備份目標，只允許 `project` 或 `personal`；Coolify 兩個 service 各自固定
- `CC_BACKUP_TMP_DIR` - 明文 dump 暫存目錄；正式容器必須是 tmpfs
- `CC_BACKUP_MAX_AGE_HOURS` - R2 committed manifest 最大允許年齡（預設 26）
- `CC_BACKUP_FRESHNESS_STATE_FILE` - freshness checker 狀態檔路徑（可選）
- `CC_MEMORY_R2_BUCKET` - R2 備份 bucket 名稱
- `CC_MEMORY_AGE_RECIPIENT` - age X25519 加密公鑰；不得把私鑰放入容器或 env
- `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` - 限定備份 bucket 的 R2 S3 相容憑證
- `AWS_ENDPOINT_URL` / `AWS_DEFAULT_REGION` - R2 S3 endpoint 與 region

## Key Design Patterns

1. **專案隔離** - 所有查詢透過 `projectId` 過濾
2. **軟刪除** - 刪除操作將 status 設為 'archived'
3. **記憶類型** - session（一般對話）和 decision（重要決策）
4. **類型安全** - TypeScript strict mode + Drizzle ORM
5. **MCP 標準** - 使用 StdioServerTransport 實作
6. **保留 namespace** - `__personal__` 為個人近況/決策/待辦的保留 projectId。forced-mode instance 可讀寫；一般 project-mode instance 一律 deny（含全專案 search 於 WHERE 排除），避免個人資料外洩到專案 context

## 決策文件工作流程

- 在進行重大架構、系統行為或 config（設定）決策前，先讀 `docs/decisions/INDEX.md` 與相關決策卡。
- 使用者或負責人明確拍板後，立即使用 `/save-decision` 建立草稿；不要等到 session（工作階段）結束或 auto compact（自動壓縮）。
- 只有使用者或負責人明確拍板的決策，才可寫入 `docs/decisions/_draft/`；agent（代理程式）不得自行接受決策。
- 若新討論只與既有決策卡相似，只能標為「未持久化推測」，不得視為已接受的決策。
- `supersedes`（取代）、`depends_on`（依賴）、`conflicts_with`（衝突）與 `related_to`（相關）四種持久化關係都須人工確認，不得由 agent 自動判定。
- 翻案時必須建立新卡，並以 `supersedes` 指向舊卡；不得直接改寫舊卡來掩蓋歷史。
- 決策接受後，須在同一個 commit（提交）更新 `docs/decisions/INDEX.md`，並執行 `npm run decisions:validate`。
- 長任務的執行進度、暫時推論與待辦寫入 plan（計畫）、progress（進度）或 handoff（交接），不得冒充正式決策。
