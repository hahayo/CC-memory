// tests/scripts/prompt-search-inject-node.test.ts
//
// scripts/run-prompt-search-inject.ts 的接線（依賴注入，不連真 DB、不碰真 HOME）。
// 鎖住：開關關閉／遞迴斷路器／不搜的 prompt／壞 session id／非 git 目錄 → 不讀 DSN、不開 DB；
// 同一個 session 只搜第一次（先認領再搜，搜失敗也不重試）；搜尋參數固定
// （限本專案、5 筆、hybrid）；有結果才印 UserPromptSubmit JSON；連線一定關。

import { mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  claimFirstPrompt,
  promptSearchStateDir,
  pruneStaleClaims,
  runPromptSearchInject,
  type PromptSearchDeps,
} from '../../scripts/run-prompt-search-inject.js';
import type { ResolvedProjectId } from '../../src/services/projects.js';
import type { MemoryIndexResult, SearchMemoriesInput } from '../../src/services/types.js';

const ENABLED = { CC_MEMORY_INJECT_PROMPT_SEARCH: 'on' };
const GIT_ROOT: ResolvedProjectId = { projectId: 'demo-project', source: 'git-root' };

function payload(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    session_id: 'session-abc',
    cwd: '/repo/demo-project',
    prompt: '盤點一下 cc memory 近期使用狀況',
    ...overrides,
  });
}

function hit(overrides: Partial<MemoryIndexResult> = {}): MemoryIndexResult {
  return {
    id: 'mem-1',
    projectId: 'demo-project',
    kind: 'rollup',
    type: 'session',
    title: '覆蓋率盤點',
    subtitle: null,
    sessionId: 'session-old',
    discoveryTokens: 10,
    occurredAt: new Date('2026-11-20T00:00:00.000Z'),
    ...overrides,
  };
}

interface Harness {
  deps: Partial<PromptSearchDeps>;
  calls: string[];
  outputs: string[];
  searchInputs: SearchMemoriesInput[];
  openedUrls: string[];
}

function harness(overrides: Partial<PromptSearchDeps> = {}): Harness {
  const calls: string[] = [];
  const outputs: string[] = [];
  const searchInputs: SearchMemoriesInput[] = [];
  const openedUrls: string[] = [];
  const claimed = new Set<string>();
  const deps: Partial<PromptSearchDeps> = {
    env: ENABLED,
    readPayload: async () => payload(),
    resolveProject: () => GIT_ROOT,
    readProjectUrl: async () => {
      calls.push('readProjectUrl');
      return 'postgres://127.0.0.1:15432/cc_memory';
    },
    claimFirstPrompt: async (sessionId) => {
      calls.push('claim');
      if (claimed.has(sessionId)) return false;
      claimed.add(sessionId);
      return true;
    },
    openDb: async (databaseUrl) => {
      calls.push('openDb');
      openedUrls.push(databaseUrl);
      return {
        db: {},
        end: async () => {
          calls.push('end');
        },
      };
    },
    search: async (_db, input) => {
      calls.push('search');
      searchInputs.push(input);
      return [hit()];
    },
    writeOutput: (line) => {
      outputs.push(line);
    },
    ...overrides,
  };
  return { deps, calls, outputs, searchInputs, openedUrls };
}

describe('runPromptSearchInject', () => {
  it('開關沒開 → 連 payload 都不讀', async () => {
    let read = false;
    const h = harness({
      env: {},
      readPayload: async () => {
        read = true;
        return payload();
      },
    });
    await runPromptSearchInject(h.deps);
    expect(read).toBe(false);
    expect(h.calls).toEqual([]);
    expect(h.outputs).toEqual([]);
  });

  it('遞迴斷路器（抽取子程序）→ 不搜', async () => {
    const h = harness({ env: { ...ENABLED, CC_MEMORY_CAPTURE_CHILD: '1' } });
    await runPromptSearchInject(h.deps);
    expect(h.calls).toEqual([]);
  });

  it.each([
    ['slash command', payload({ prompt: '/model' })],
    ['太短', payload({ prompt: 'B' })],
    ['壞 JSON', '{not json'],
    ['缺 cwd', payload({ cwd: undefined })],
    ['session id 不安全', payload({ session_id: '../x' })],
    ['缺 session id', payload({ session_id: undefined })],
  ])('%s → 不認領、不讀 DSN、不開 DB', async (_name, raw) => {
    const h = harness({ readPayload: async () => raw });
    await runPromptSearchInject(h.deps);
    expect(h.calls).toEqual([]);
    expect(h.outputs).toEqual([]);
  });

  it('非 git 且無 marker 的目錄（cwd basename 撞名）→ 不認領、不開 DB', async () => {
    const h = harness({ resolveProject: () => ({ projectId: 'demo-project', source: 'cwd-basename' }) });
    await runPromptSearchInject(h.deps);
    expect(h.calls).toEqual([]);
  });

  it('解析到保留 namespace（__personal__）→ 不認領、不讀 DSN、不開 DB', async () => {
    const h = harness({ resolveProject: () => ({ projectId: '__personal__', source: 'marker' }) });
    await runPromptSearchInject(h.deps);
    expect(h.calls).toEqual([]);
    expect(h.outputs).toEqual([]);
  });

  it('把 payload 的 cwd 以 cwdIsExplicit:true 餵給 resolver', async () => {
    const seen: unknown[] = [];
    const h = harness({
      resolveProject: (input) => {
        seen.push(input);
        return GIT_ROOT;
      },
    });
    await runPromptSearchInject(h.deps);
    expect(seen).toEqual([{ cwd: '/repo/demo-project', cwdIsExplicit: true }]);
  });

  it('第一則訊息 → 認領、搜尋（限本專案、5 筆、hybrid）、印 UserPromptSubmit JSON、關連線', async () => {
    const h = harness();
    await runPromptSearchInject(h.deps);

    expect(h.calls).toEqual(['claim', 'readProjectUrl', 'openDb', 'search', 'end']);
    expect(h.openedUrls).toEqual(['postgres://127.0.0.1:15432/cc_memory']);
    expect(h.searchInputs).toEqual([
      {
        query: '盤點一下 cc memory 近期使用狀況',
        projectId: 'demo-project',
        limit: 5,
        mode: 'hybrid',
        querySurface: 'mcp',
      },
    ]);
    expect(h.outputs).toHaveLength(1);
    const parsed = JSON.parse(h.outputs[0]) as {
      hookSpecificOutput: { hookEventName: string; additionalContext: string };
    };
    expect(parsed.hookSpecificOutput.hookEventName).toBe('UserPromptSubmit');
    expect(parsed.hookSpecificOutput.additionalContext).toContain('source=cc-memory-inject');
    expect(parsed.hookSpecificOutput.additionalContext).toContain('覆蓋率盤點');
  });

  it('CC_MEMORY_PROMPT_SEARCH_MODE=keyword → 搜尋改用 keyword', async () => {
    const h = harness({ env: { ...ENABLED, CC_MEMORY_PROMPT_SEARCH_MODE: 'keyword' } });
    await runPromptSearchInject(h.deps);
    expect(h.searchInputs.map((input) => input.mode)).toEqual(['keyword']);
  });

  it('同一個 session 第二則訊息 → 不再搜', async () => {
    const h = harness();
    await runPromptSearchInject(h.deps);
    await runPromptSearchInject(h.deps);
    expect(h.calls.filter((c) => c === 'search')).toHaveLength(1);
    expect(h.outputs).toHaveLength(1);
  });

  it('搜不到東西 → 不印任何輸出，連線照關', async () => {
    const h = harness({ search: async () => [] });
    await runPromptSearchInject(h.deps);
    expect(h.outputs).toEqual([]);
  });

  it('搜尋丟錯 → 往外丟（由進入點吞掉）、連線照關、同 session 不重試', async () => {
    const ended: string[] = [];
    const h = harness({
      openDb: async () => ({
        db: {},
        end: async () => {
          ended.push('end');
        },
      }),
      search: async () => {
        throw new Error('db down');
      },
    });
    await expect(runPromptSearchInject(h.deps)).rejects.toThrow('db down');
    expect(ended).toEqual(['end']);

    let searchedAgain = false;
    await runPromptSearchInject({
      ...h.deps,
      search: async () => {
        searchedAgain = true;
        return [hit()];
      },
    });
    expect(searchedAgain).toBe(false);
    expect(h.outputs).toEqual([]);
  });
});

describe('claimFirstPrompt / pruneStaleClaims（真檔案系統，臨時目錄）', () => {
  let stateDir: string;

  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), 'ccm-prompt-search-'));
  });

  afterEach(() => {
    rmSync(stateDir, { recursive: true, force: true });
  });

  it('同一個 session 只有第一次認領成功；目錄不存在會自己建', async () => {
    const dir = join(stateDir, 'nested', 'claims');
    expect(await claimFirstPrompt('session-abc', dir)).toBe(true);
    expect(await claimFirstPrompt('session-abc', dir)).toBe(false);
    expect(await claimFirstPrompt('session-def', dir)).toBe(true);
    expect(readdirSync(dir).sort()).toEqual(['session-abc.claimed', 'session-def.claimed']);
  });

  it('pruneStaleClaims 只刪超過保存期的空記號檔；別的檔案、子目錄、同副檔名但有內容或檔名不像 session id 的都不碰', async () => {
    const now = Date.parse('2026-12-05T00:00:00.000Z');
    const longAgo = new Date(now - 40 * 86_400_000);
    const yesterday = new Date(now - 86_400_000);
    const touch = (name: string, when: Date): void => {
      writeFileSync(join(stateDir, name), '');
      utimesSync(join(stateDir, name), when, when);
    };
    touch('old-session.claimed', longAgo);
    touch('fresh-session.claimed', yesterday);
    touch('unrelated-cache.json', longAgo);
    touch('old-session', longAgo);
    touch('export.csv.claimed', longAgo);
    writeFileSync(join(stateDir, 'has-data.claimed'), 'someone else data');
    utimesSync(join(stateDir, 'has-data.claimed'), longAgo, longAgo);
    mkdirSync(join(stateDir, 'dir.claimed'));
    utimesSync(join(stateDir, 'dir.claimed'), longAgo, longAgo);

    await pruneStaleClaims(stateDir, now);

    expect(readdirSync(stateDir).sort()).toEqual(
      [
        'dir.claimed',
        'export.csv.claimed',
        'fresh-session.claimed',
        'has-data.claimed',
        'old-session',
        'unrelated-cache.json',
      ].sort()
    );
  });

  it('promptSearchStateDir 只收絕對路徑的覆蓋值，其餘（相對路徑、空白）退回預設', () => {
    expect(promptSearchStateDir({ CC_MEMORY_PROMPT_SEARCH_STATE_DIR: '/abs/claims' })).toBe(
      '/abs/claims'
    );
    const fallback = promptSearchStateDir({});
    expect(fallback.endsWith(join('.cache', 'cc-memory', 'prompt-search'))).toBe(true);
    expect(promptSearchStateDir({ CC_MEMORY_PROMPT_SEARCH_STATE_DIR: './claims' })).toBe(fallback);
    expect(promptSearchStateDir({ CC_MEMORY_PROMPT_SEARCH_STATE_DIR: ' /abs ' })).toBe(fallback);
  });

  it('pruneStaleClaims 目錄不存在 → 靜默', async () => {
    await expect(pruneStaleClaims(join(stateDir, 'missing'), Date.now())).resolves.toBeUndefined();
  });
});
