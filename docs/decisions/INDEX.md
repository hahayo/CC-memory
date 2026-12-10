# 決策索引

> 本檔只提供導覽；各決策卡才是 SSOT（Single Source of Truth，單一真相來源）。語意相似是即時計算結果，只有卡片 frontmatter（檔頭）中的四種關係才是持久化關係。

## 正式決策

| ID | 狀態 | 日期 | 標題 | 決策卡 |
|---|---|---|---|---|
| `DEC-20261210T121833Z-observed-at-uses-transcript-time` | active | 2026-12-10 | observed_at 改用對話檔的時間，並加保護維持同場順序 | [開啟](./DEC-20261210T121833Z-observed-at-uses-transcript-time.md) |
| `DEC-20261122T093907Z-switch-embedding-to-local-bge-m3` | active | 2026-11-22 | embedding 從 Gemini gemini-embedding-001 改用本機 bge-m3，並刪除未被使用的 observations HNSW 索引 | [開啟](./DEC-20261122T093907Z-switch-embedding-to-local-bge-m3.md) |
| `DEC-20260903T183019Z-capture-worker-fresh-first-ordering` | active | 2026-09-03 | auto-capture worker 改為 fresh-first：最近有動的 session 先處理，並修掉 cursor 消失就從頭重來 | [開啟](./DEC-20260903T183019Z-capture-worker-fresh-first-ordering.md) |
| `DEC-20260903T183019Z-session-start-inject-repo-only-and-enable` | active | 2026-09-03 | SessionStart 注入：DSN 一律讀 ~/.ccm-project-url、非 git 且無 marker 不注入、開關 CC_MEMORY_INJECT_RECENT 打開 | [開啟](./DEC-20260903T183019Z-session-start-inject-repo-only-and-enable.md) |
| `DEC-20260902T151857Z-align-project-id-with-capture-hooks` | active | 2026-09-02 | project_id 解析對齊 capture hooks：server 第 4 層改為 git 根目錄名 | [開啟](./DEC-20260902T151857Z-align-project-id-with-capture-hooks.md) |
| `DEC-20260823T044312Z-codex-primary-haiku-fallback-sandbox` | active | 2026-08-23 | auto-capture 主力 LLM 改 codex-cli，haiku 降為 fallback（退回），並採 bwrap+execpolicy 沙箱 | [開啟](./DEC-20260823T044312Z-codex-primary-haiku-fallback-sandbox.md) |
| `DEC-20260818T125648Z-redact-embedding-egress-and-backfill-with-gemini-001` | active | 2026-08-18 | 遮蔽 embedding 外送內容並以 gemini-embedding-001 完成補算 | [開啟](./DEC-20260818T125648Z-redact-embedding-egress-and-backfill-with-gemini-001.md) |
| `DEC-20260716T092938Z-cross-client-hook-driven-memory-flow` | active | 2026-07-16 | Claude Code 與 Codex 共用 hooks（掛鉤）驅動記憶流程 | [開啟](./DEC-20260716T092938Z-cross-client-hook-driven-memory-flow.md) |
| `DEC-20260714T182133Z-keep-parent-session-rollup` | active | 2026-07-15 | 多路徑擷取維持母工作階段彙總 | [開啟](./DEC-20260714T182133Z-keep-parent-session-rollup.md) |
| `DEC-20260714T170309Z-isolate-only-failed-capture-chunk` | active | 2026-07-15 | 大型語言模型最終失敗僅隔離單一分塊 | [開啟](./DEC-20260714T170309Z-isolate-only-failed-capture-chunk.md) |
| `DEC-20260711T052245Z-git-first-decision-wiki` | active | 2026-07-11 | 採用 Git-first 決策 Wiki | [開啟](./DEC-20260711T052245Z-git-first-decision-wiki.md) |
| `ADR-001` | active | 2026-06-09 | Phase 3 隔離策略：RLS → 獨立 Personal DB | [開啟](../personal-hub/decisions/ADR-001-phase3-separate-db.md) |

## 使用方式

重大架構、行為或 config（設定）決策前，先從本表找到相關卡，再沿 `supersedes`、`depends_on`、`conflicts_with`、`related_to` 讀取沿革。候選卡位於 [`_draft/`](./_draft/)，不具決策權威。
