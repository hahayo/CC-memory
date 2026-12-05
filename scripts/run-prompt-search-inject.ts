// scripts/run-prompt-search-inject.ts — UserPromptSubmit 首則訊息自動搜尋 CLI（薄殼）。
//
// 流程：讀 hook payload JSON（stdin，欄位 session_id／cwd／prompt）→ 這則該不該搜
//   （slash command、背景通知、太短都不搜）→ resolveProjectIdDetailed（只認 marker／git-root，
//   與 SessionStart 注入同一條規則）→ 認領「這個 session 的第一則」（原子建檔，之後的訊息
//   一律不搜）→ 安全讀 ~/.ccm-project-url → 唯讀連線 → 搜本專案前 5 筆 → 印
//   UserPromptSubmit hook protocol JSON。
//
// 先認領再搜：DB 連不上或逾時時，同一個 session 不會每則訊息都再等一次。
// 代價是那個 session 就沒有自動搜尋結果（best-effort，模型仍可自己呼叫 cc_memory_search）。
//
// 環境隔離：搜尋模組（src/services/memories.ts）會連帶載入 src/config.ts，它開頭
// `import 'dotenv/config'`。所以本檔靜態 import 不碰那條鏈，預設的 search 依賴先套
// searchEnvIsolation（不讀 .env、向量固定本機、清掉 forced personal 變數）才動態載入。
//
// 全程 best-effort：任何錯誤一律「空 stdout、exit 0」，絕不擋使用者送出訊息。
// 不寫 search_feedback（自動搜尋不是使用者主動查詢，混進去會污染搜尋品質統計）。

import { lstat, mkdir, open, readdir, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import {
  resolveProjectIdDetailed,
  type ResolveProjectIdInput,
  type ResolvedProjectId,
} from '../src/services/projects.js';
import { isReservedProjectId } from '../src/services/scope-policy.js';
import {
  CLAIM_FILE_SUFFIX,
  buildUserPromptSubmitOutput,
  isSafeSessionId,
  promptSearchEnabled,
  resolvePromptSearchMode,
  searchEnvIsolation,
  toSearchQuery,
} from '../src/services/prompt-search-inject.js';
import type { DbClient, MemoryIndexResult, SearchMemoriesInput } from '../src/services/types.js';
import { readSecureMode0600RegularFile } from '../src/utils/secure-file.js';

const PROJECT_URL_FILE_NAME = '.ccm-project-url';
const SEARCH_LIMIT = 5;
const CLAIM_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

export interface PromptSearchDbHandle {
  db: DbClient;
  end: () => Promise<void>;
}

export interface PromptSearchDeps {
  env: Record<string, string | undefined>;
  readPayload: () => Promise<string>;
  resolveProject: (input: ResolveProjectIdInput) => ResolvedProjectId;
  /** 原子認領「這個 session 的第一則訊息」；已被認領回 false。 */
  claimFirstPrompt: (sessionId: string) => Promise<boolean>;
  readProjectUrl: () => Promise<string>;
  openDb: (databaseUrl: string) => Promise<PromptSearchDbHandle>;
  search: (db: DbClient, input: SearchMemoriesInput) => Promise<MemoryIndexResult[]>;
  writeOutput: (line: string) => void;
}

interface PromptPayload {
  sessionId: string;
  cwd: string;
  query: string;
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** payload 進邊界時轉一次型別；任何一欄不合格 → null（這則不搜）。 */
function parsePayload(raw: string): PromptPayload | null {
  let parsed: { session_id?: unknown; cwd?: unknown; prompt?: unknown };
  try {
    parsed = JSON.parse(raw) as typeof parsed;
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  if (typeof parsed.cwd !== 'string' || parsed.cwd.trim().length === 0) return null;
  if (!isSafeSessionId(parsed.session_id)) return null;
  const query = toSearchQuery(parsed.prompt);
  if (query === null) return null;
  return { sessionId: parsed.session_id, cwd: parsed.cwd, query };
}

/** 只收絕對路徑的覆蓋值（hook 殼與本程序的 cwd 不同，相對路徑兩邊會指到不同地方）。 */
export function promptSearchStateDir(env: Record<string, string | undefined>): string {
  const override = env.CC_MEMORY_PROMPT_SEARCH_STATE_DIR ?? '';
  return path.isAbsolute(override)
    ? override
    : path.join(homedir(), '.cache', 'cc-memory', 'prompt-search');
}

export function claimFilePath(stateDir: string, sessionId: string): string {
  return path.join(stateDir, `${sessionId}${CLAIM_FILE_SUFFIX}`);
}

/** 以 O_EXCL 建空記號檔：建成功＝第一次；已存在＝不是第一次。重跑安全。 */
export async function claimFirstPrompt(sessionId: string, stateDir: string): Promise<boolean> {
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  try {
    const handle = await open(claimFilePath(stateDir, sessionId), 'wx', 0o600);
    await handle.close();
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  }
}

/**
 * 刪掉超過保存期的記號檔（一場對話一個空檔，不清會一直累積）。best-effort。
 * 只刪長得像本功能記號的檔：檔名是「安全 session id＋.claimed」、一般檔、而且是空檔。
 * 目錄被指到共用位置時，別人的檔案（含同副檔名但有內容的）不會被清掉。
 * 30 天後續接的舊 session 會再搜一次，可接受。
 */
export async function pruneStaleClaims(stateDir: string, now: number): Promise<void> {
  let names: string[];
  try {
    names = await readdir(stateDir);
  } catch {
    return;
  }
  await Promise.all(
    names.map(async (name) => {
      if (!name.endsWith(CLAIM_FILE_SUFFIX)) return;
      if (!isSafeSessionId(name.slice(0, -CLAIM_FILE_SUFFIX.length))) return;
      const file = path.join(stateDir, name);
      try {
        const info = await lstat(file);
        if (info.isFile() && info.size === 0 && now - info.mtimeMs > CLAIM_RETENTION_MS) {
          await unlink(file);
        }
      } catch {
        // 別的程序剛刪掉或權限不符：略過。
      }
    })
  );
}

async function readSecureProjectUrl(): Promise<string> {
  const filePath = path.join(homedir(), PROJECT_URL_FILE_NAME);
  const value = (await readSecureMode0600RegularFile(filePath, 'project database url file')).trim();
  if (!value) {
    throw new Error(`project database url file is empty: ${filePath}`);
  }
  return value;
}

async function openReadOnlyDb(databaseUrl: string): Promise<PromptSearchDbHandle> {
  const postgres = (await import('postgres')).default;
  const { drizzle } = await import('drizzle-orm/postgres-js');
  const client = postgres(databaseUrl, {
    max: 1,
    connect_timeout: 2,
    idle_timeout: 2,
    onnotice: () => undefined,
    connection: {
      statement_timeout: 2500,
      default_transaction_read_only: true,
      application_name: 'cc-memory-prompt-search',
    },
  });
  const end = (): Promise<void> => client.end({ timeout: 1 }).catch(() => undefined);
  // 連線字串的查詢參數會蓋過上面的 connection 設定（postgres.js 的合併順序），
  // 所以連上後讀回來核對；不是 on 就不搜。
  try {
    const [row] = await client<{ default_transaction_read_only: string }[]>`
      show default_transaction_read_only`;
    if (row?.default_transaction_read_only !== 'on') {
      throw new Error('prompt search connection is not read-only');
    }
  } catch (error) {
    await end();
    throw error;
  }
  return { db: drizzle(client), end };
}

/** 套完環境隔離才載入搜尋模組（它會連帶載入 src/config.ts）。這裡改的是本程序自己的 env。 */
function isolatedSearch(databaseUrl: string): PromptSearchDeps['search'] {
  return async (db, input) => {
    const isolation = searchEnvIsolation(databaseUrl);
    for (const name of isolation.unset) {
      delete process.env[name];
    }
    Object.assign(process.env, isolation.set);
    const { searchMemoryIndexes } = await import('../src/services/memories.js');
    return (await searchMemoryIndexes(db, input)).results;
  };
}

const DEFAULT_DEPS: Omit<PromptSearchDeps, 'search'> = {
  env: process.env,
  readPayload: readStdin,
  resolveProject: resolveProjectIdDetailed,
  claimFirstPrompt: (sessionId) => claimFirstPrompt(sessionId, promptSearchStateDir(process.env)),
  readProjectUrl: readSecureProjectUrl,
  openDb: openReadOnlyDb,
  writeOutput: (line) => {
    process.stdout.write(`${line}\n`);
  },
};

function isSearchableProjectSource(resolved: ResolvedProjectId): boolean {
  return resolved.source === 'marker' || resolved.source === 'git-root';
}

export async function runPromptSearchInject(
  overrides: Partial<PromptSearchDeps> = {}
): Promise<void> {
  const deps = { ...DEFAULT_DEPS, ...overrides };

  // 遞迴 capture 斷路器：抽取子程序（帶 CC_MEMORY_CAPTURE_CHILD）的訊息不搜。
  if (deps.env.CC_MEMORY_CAPTURE_CHILD) {
    return;
  }
  if (!promptSearchEnabled(deps.env)) {
    return;
  }

  const payload = parsePayload(await deps.readPayload());
  if (!payload) {
    return;
  }

  const resolved = deps.resolveProject({ cwd: payload.cwd, cwdIsExplicit: true });
  // 保留 namespace（__personal__）一律不搜：專案連線檔若誤指個人資料庫，個人記憶不得進專案對話。
  if (!isSearchableProjectSource(resolved) || isReservedProjectId(resolved.projectId)) {
    return;
  }

  if (!(await deps.claimFirstPrompt(payload.sessionId))) {
    return;
  }

  const databaseUrl = await deps.readProjectUrl();
  const search = deps.search ?? isolatedSearch(databaseUrl);
  const handle = await deps.openDb(databaseUrl);
  try {
    const results = await search(handle.db, {
      query: payload.query,
      projectId: resolved.projectId,
      limit: SEARCH_LIMIT,
      mode: resolvePromptSearchMode(deps.env),
      querySurface: 'mcp',
    });
    const output = buildUserPromptSubmitOutput(resolved.projectId, results);
    if (output) {
      deps.writeOutput(output);
    }
  } finally {
    await handle.end();
  }
}

const isMain =
  process.argv[1] !== undefined &&
  path.basename(process.argv[1]).replace(/\.[cm]?[jt]s$/, '') === 'run-prompt-search-inject';

if (isMain) {
  runPromptSearchInject()
    .catch(() => {
      // best-effort：吞掉所有錯誤，維持空 stdout、exit 0，不擋使用者送出訊息。
    })
    .then(() => pruneStaleClaims(promptSearchStateDir(process.env), Date.now()))
    .catch(() => undefined)
    .finally(() => {
      process.exitCode = 0;
    });
}
