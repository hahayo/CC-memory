#!/usr/bin/env bash
# CC-memory UserPromptSubmit hook：session 的第一則訊息自動搜一次記憶，把最相關的幾筆索引塞給模型。
# Local-only and best-effort: every path exits 0. Never blocks the user's prompt.
#
# 與 session-start-inject.sh 同一套防線：
#   - 自有開關 CC_MEMORY_INJECT_PROMPT_SEARCH（預設關）；非 on 在 bash 層擋掉，不 spawn Node。
#   - 遞迴 capture 斷路器：抽取子程序（CC_MEMORY_CAPTURE_CHILD）的訊息不搜。
#   - 只在 cwd 位於 git repo 內才搜；DSN 一律來自 ~/.ccm-project-url（0600、非 symlink、非空）。
#   - spawn Node 前 unset forced personal 相關變數；DOTENV_CONFIG_PATH=/dev/null 讓搜尋模組連帶載入的
#     src/config.ts 不讀 repo 的 .env；向量固定本機、清掉 GEMINI_API_KEY，訊息內容不送第三方。
#     （搜尋字詞會經 SSH tunnel 送到使用者自己的專案資料庫當查詢參數，與 cc_memory_search 相同。）
#   - 本殼不印 DSN、不印訊息內容、不寫 log。
#
# 每則訊息都會觸發這支，但只有第一則要搜：記號檔已存在就在 bash 層直接退出（不付 tsx 冷啟動）。

if [[ -n "${CC_MEMORY_CAPTURE_CHILD:-}" ]]; then
  exit 0
fi

search_flag="$(printf '%s' "${CC_MEMORY_INJECT_PROMPT_SEARCH:-}" | tr '[:upper:]' '[:lower:]' | tr -d '[:space:]')"
if [[ "$search_flag" != "on" ]]; then
  exit 0
fi

if [[ -z "${HOME:-}" ]]; then
  exit 0
fi

export LC_ALL=C.UTF-8
script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" >/dev/null 2>&1 && pwd)"
# 共用 helper（json_unescape / find_repo_root，REPLY 回傳）；找不到就靜默退出（best-effort）。
# shellcheck source=hooks/capture-common.sh
source "$script_dir/capture-common.sh" 2>/dev/null || exit 0

payload="$(cat 2>/dev/null)"

# 快速路徑：這個 session 已經搜過（記號檔存在）→ 直接退出。session id 只收安全字元（會當檔名）。
session_id=''
session_regex='"session_id"[[:space:]]*:[[:space:]]*"([A-Za-z0-9_-]{1,128})"'
if [[ "$payload" =~ $session_regex ]]; then
  session_id="${BASH_REMATCH[1]}"
fi
if [[ -z "$session_id" ]]; then
  exit 0
fi
# 記號目錄只收絕對路徑的覆蓋值（本殼與 Node 的 cwd 不同，相對路徑兩邊會指到不同地方）；
# 解析後 export 給 Node，兩邊用同一個值。
state_dir="${CC_MEMORY_PROMPT_SEARCH_STATE_DIR:-}"
if [[ "$state_dir" != /* ]]; then
  state_dir="$HOME/.cache/cc-memory/prompt-search"
fi
export CC_MEMORY_PROMPT_SEARCH_STATE_DIR="$state_dir"
if [[ -e "$state_dir/$session_id.claimed" ]]; then
  exit 0
fi

cwd=''
cwd_regex='"cwd"[[:space:]]*:[[:space:]]*"((\\.|[^"\\])*)"'
if [[ "$payload" =~ $cwd_regex ]]; then
  json_unescape "${BASH_REMATCH[1]}"
  cwd="$REPLY"
fi
if [[ -z "$cwd" ]]; then
  exit 0
fi
# 非 git 目錄（無 .git/HEAD、非 worktree）→ 不搜。Node 端 resolveProjectIdDetailed 仍是最終判定。
find_repo_root "$cwd" || exit 0

# DSN 檔不安全就不搜（Node 端再以 O_NOFOLLOW+fstat 覆核並自己讀內容，本殼不讀值）。
url_file="$HOME/.ccm-project-url"
if [[ -L "$url_file" || ! -f "$url_file" || ! -s "$url_file" ]]; then
  exit 0
fi
url_mode="$(stat -c '%a' "$url_file" 2>/dev/null || stat -f '%Lp' "$url_file" 2>/dev/null || printf '')"
if [[ "$url_mode" != "600" ]]; then
  exit 0
fi

unset CC_FORCE_PROJECT_ID DATABASE_URL_PERSONAL CC_MEMORY_PROJECT_ID DATABASE_URL GEMINI_API_KEY EMBEDDING_LOCAL_URL
# dotenv 的其他開關：DEBUG 非空就會把診斷印到 stdout；DOTENV_KEY 會改去解密 vault。
unset DOTENV_CONFIG_DEBUG DOTENV_CONFIG_ENCODING DOTENV_CONFIG_OVERRIDE DOTENV_CONFIG_DOTENV_KEY DOTENV_KEY
export DOTENV_CONFIG_PATH=/dev/null
export EMBEDDING_PROVIDER=local

repo_root="$(dirname "$script_dir")"

# 總上限（CC_MEMORY_PROMPT_SEARCH_TIMEOUT_SEC，預設 5 秒）涵蓋 loader、連線、向量、查詢；
# 逾時就放棄，訊息照常送出。-k 1：SIGTERM 後 1 秒補 SIGKILL，硬上限才守得住。
# 2026-12-05 實測（經 SSH tunnel、單連線）：hybrid 冷啟動全程約 3.5 秒（三次 3.4–3.6）。
# 直接 node --import tsx：比 npx tsx 少約 0.45 秒啟動時間。
timeout_sec="${CC_MEMORY_PROMPT_SEARCH_TIMEOUT_SEC:-5}"
if [[ ! "$timeout_sec" =~ ^[1-9][0-9]?$ ]]; then
  timeout_sec=5
fi
( cd "$repo_root" && printf '%s' "$payload" | timeout -k 1 "$timeout_sec" node --import tsx scripts/run-prompt-search-inject.ts ) || true
exit 0
