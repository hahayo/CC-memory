// src/services/recent-activity.ts
//
// v0.5 M4 4b — Recent Activity builder。
// SessionStart injector 的資料來源：只讀「最近 rollup memories」的輕索引，
// observations 只查 active 連結 id / rollup_memory_id / observed_at 三欄，不查全文；
// discovery_tokens 仍只讀 metadata，不現算。
//
// 2026-12-05 改版（使用者拍板：開場少給幾場、每場給完整一點）：
//   - 預設 6 列、摘要 300 字元（原 20 列、120 字元，實際上線時都被壓到 60 字元）。
//   - active observation 少於 MIN_OBSERVATIONS 的短對話不列（審查用的短 session 是雜訊）；
//     全部都低於門檻時退回不過濾，新專案不會變成完全沒有注入。
//   - token budget 量「實際注入的渲染文字」，超過時先丟最舊列、再縮摘要（原本相反）。
// 產出帶 source='cc-memory-inject' marker，capture worker 看到會排除（注入污染防線，
// 見 docs/auto-capture-v0.5/plan.md §Injection Pollution Defense）。

import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import { observations, projectMemories, type Memory } from '../db/schema.js';
import { estimateDiscoveryTokens } from './capture-llm.js';
import { ForbiddenError, InvalidArgumentError } from './errors.js';
import type { DbClient } from './types.js';

const DEFAULT_LIMIT = 6;
const DEFAULT_TOKEN_BUDGET = 1200;
// summaryExcerpt 上限；超過 budget 且列數已降到 MIN_ROWS_BEFORE_SHRINK 時才壓到 SHRUNK。
const EXCERPT_MAX_CHARS = 300;
const EXCERPT_SHRUNK_CHARS = 120;
// budget 第一步丟列的下限：低於這個列數就改縮摘要，不再丟列。
const MIN_ROWS_BEFORE_SHRINK = 3;
// 短對話門檻：active observation 少於這個數的 rollup 不列。
const DEFAULT_MIN_OBSERVATIONS = 10;
// 過濾在 SQL LIMIT 之後才做得了（要先數 observation），所以候選要多撈。
const CANDIDATE_MULTIPLIER = 5;
const CANDIDATE_MAX = 100;

export interface RecentActivityRow {
  id: string;
  updatedAt: string; // ISO 8601
  summaryExcerpt: string;
  /** 讀 observations active 連結；drill-down 用，無 active observation → [] */
  observationIds: string[];
  observationCount: number;
  /** 讀 metadata.capture.discovery_tokens，不現算 */
  discoveryTokens: number;
}

export interface RecentActivityResult {
  /** 注入污染防線 marker（capture worker 看到會排除） */
  source: 'cc-memory-inject';
  projectId: string;
  rows: RecentActivityRow[];
}

export interface BuildRecentActivityInput {
  projectId: string;
  limit?: number;
  tokenBudget?: number;
  /** active observation 少於這個數的 rollup 不列；0 = 不過濾。預設 10。 */
  minObservations?: number;
}

export async function buildRecentActivity(
  db: DbClient,
  input: BuildRecentActivityInput
): Promise<RecentActivityResult> {
  const { projectId } = input;
  if (typeof projectId !== 'string' || projectId.trim().length === 0) {
    throw new InvalidArgumentError('buildRecentActivity: projectId 必須為非空字串', { projectId });
  }
  // ScopePolicy 語義：__personal__ 是保留 namespace，不得出現在任何 project 結果。
  if (projectId === '__personal__') {
    throw new ForbiddenError('buildRecentActivity: __personal__ 不得出現在任何結果', { projectId });
  }

  const limit = input.limit ?? DEFAULT_LIMIT;
  const tokenBudget = input.tokenBudget ?? DEFAULT_TOKEN_BUDGET;
  if (!Number.isInteger(limit) || limit <= 0) {
    throw new InvalidArgumentError('buildRecentActivity: limit 必須為正整數', { limit });
  }
  if (!Number.isFinite(tokenBudget) || tokenBudget <= 0) {
    throw new InvalidArgumentError('buildRecentActivity: tokenBudget 必須為正數', {
      tokenBudget,
    });
  }

  const minObservations = input.minObservations ?? DEFAULT_MIN_OBSERVATIONS;
  if (!Number.isInteger(minObservations) || minObservations < 0) {
    throw new InvalidArgumentError('buildRecentActivity: minObservations 必須為非負整數', {
      minObservations,
    });
  }

  const candidateLimit = Math.max(limit, Math.min(limit * CANDIDATE_MULTIPLIER, CANDIDATE_MAX));
  const memories = await queryRecentRollups(db, projectId, candidateLimit);
  const observationIdsByRollup = await queryActiveObservationIdsByRollup(
    db,
    memories.map((memory) => memory.id)
  );
  const candidates = memories.map((memory) =>
    toRow(memory, observationIdsByRollup.get(memory.id) ?? [])
  );
  const rows = applyTokenBudget(
    selectSubstantialRows(candidates, minObservations).slice(0, limit),
    tokenBudget
  );

  return { source: 'cc-memory-inject', projectId, rows };
}

/**
 * 濾掉短對話。全部都低於門檻（新專案、或抽取還沒追上）→ 退回不過濾，
 * 寧可給短的也不要整段消失。
 */
function selectSubstantialRows(
  rows: RecentActivityRow[],
  minObservations: number
): RecentActivityRow[] {
  const substantial = rows.filter((row) => row.observationCount >= minObservations);
  return substantial.length > 0 ? substantial : rows;
}

/** 單列的注入文字。budget 量的就是這個，renderer 也用這個，兩邊不會漂移。 */
export function renderRecentActivityRow(row: RecentActivityRow): string {
  return `- [${row.id}] updated=${row.updatedAt} observations=${row.observationCount} :: ${row.summaryExcerpt}`;
}

// ---------------------------------------------------------------------------
// 查詢：最近 rollup（= metadata 有 capture key，M3 既有判別慣例），
// status='active'、updated_at DESC、LIMIT。不查 observations 全文。
// ---------------------------------------------------------------------------

async function queryRecentRollups(
  db: DbClient,
  projectId: string,
  limit: number
): Promise<Memory[]> {
  return (await db
    .select()
    .from(projectMemories)
    .where(
      and(
        eq(projectMemories.projectId, projectId),
        eq(projectMemories.status, 'active'),
        // rollup 判別：metadata->'capture' 存在（manual memory 無此 key，被排除）。
        sql`${projectMemories.metadata} -> 'capture' IS NOT NULL`
      )
    )
    // desc(id) 次要 tie-break：updated_at 相同時順序穩定（budget 第三步「丟最舊」需確定性）
    .orderBy(desc(projectMemories.updatedAt), desc(projectMemories.id))
    .limit(limit)) as Memory[];
}

// ---------------------------------------------------------------------------
// 查詢：rollup 對應 active observations 輕索引。
// 只選 id / rollup_memory_id / observed_at；refine_delete 封存 observation 後，
// 注入索引會從讀取端即時反映 active 過濾，不回寫 metadata.capture.observation_ids。
// ---------------------------------------------------------------------------

async function queryActiveObservationIdsByRollup(
  db: DbClient,
  rollupIds: string[]
): Promise<Map<string, string[]>> {
  if (rollupIds.length === 0) {
    return new Map();
  }

  const rows = (await db
    .select({
      id: observations.id,
      rollupMemoryId: observations.rollupMemoryId,
      observedAt: observations.observedAt,
    })
    .from(observations)
    .where(and(inArray(observations.rollupMemoryId, rollupIds), eq(observations.status, 'active')))
    .orderBy(asc(observations.observedAt))) as Array<{
    id: string;
    rollupMemoryId: string | null;
    observedAt: Date | string;
  }>;

  const idsByRollup = new Map<string, string[]>();
  for (const row of rows) {
    if (!row.rollupMemoryId) continue;
    const ids = idsByRollup.get(row.rollupMemoryId) ?? [];
    ids.push(row.id);
    idsByRollup.set(row.rollupMemoryId, ids);
  }
  return idsByRollup;
}

// ---------------------------------------------------------------------------
// Row 映射：memory 本體 + metadata.capture.discovery_tokens + active observation ids。
// observationIds/count 由讀取端 active 過濾產生，不再讀 stale metadata.capture.observation_ids。
// ---------------------------------------------------------------------------

function toRow(memory: Memory, observationIds: string[]): RecentActivityRow {
  const capture = readCapture(memory.metadata);
  return {
    id: memory.id,
    updatedAt: toIso(memory.updatedAt),
    summaryExcerpt: makeExcerpt(memory.summary, EXCERPT_MAX_CHARS),
    observationIds,
    observationCount: observationIds.length,
    discoveryTokens: readDiscoveryTokens(capture),
  };
}

function readCapture(metadata: unknown): Record<string, unknown> | null {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return null;
  const capture = (metadata as { capture?: unknown }).capture;
  if (!capture || typeof capture !== 'object' || Array.isArray(capture)) return null;
  return capture as Record<string, unknown>;
}

function readDiscoveryTokens(capture: Record<string, unknown> | null): number {
  // 只讀 metadata；缺值或非 finite number → 0，絕不現算、絕不重估。
  const value = capture?.discovery_tokens;
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function toIso(value: Date | string | null): string {
  if (value instanceof Date) return value.toISOString();
  return new Date(value ?? 0).toISOString();
}

function makeExcerpt(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}…`;
}

// ---------------------------------------------------------------------------
// Token budget：估「實際注入的渲染文字」（不含 observationIds——它從不被渲染）。
// 超過時三步：先丟最舊列（留到 MIN_ROWS_BEFORE_SHRINK 列為止）→ 摘要縮到 SHRUNK → 繼續丟最舊列。
// 「少而完整」優先於「多而破碎」：原本先縮摘要的順序會讓每列都只剩看不出結論的半句話。
// 不 mutate 傳入 rows，每步建副本。rows 依 updated_at DESC，最舊在陣列尾端。
// ---------------------------------------------------------------------------

function renderedTokens(rows: RecentActivityRow[]): number {
  return estimateDiscoveryTokens(rows.map(renderRecentActivityRow).join('\n'));
}

function dropOldestUntil(
  rows: RecentActivityRow[],
  budget: number,
  minRows: number
): RecentActivityRow[] {
  let end = rows.length;
  while (end > minRows && renderedTokens(rows.slice(0, end)) > budget) {
    end -= 1;
  }
  return rows.slice(0, end);
}

function applyTokenBudget(rows: RecentActivityRow[], budget: number): RecentActivityRow[] {
  if (rows.length === 0 || renderedTokens(rows) <= budget) return rows;

  const fewer = dropOldestUntil(rows, budget, MIN_ROWS_BEFORE_SHRINK);
  if (renderedTokens(fewer) <= budget) return fewer;

  const shrunk = fewer.map((row) => ({
    ...row,
    summaryExcerpt: makeExcerpt(row.summaryExcerpt, EXCERPT_SHRUNK_CHARS),
  }));
  return dropOldestUntil(shrunk, budget, 0);
}
