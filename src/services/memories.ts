// src/services/memories.ts
//
// Memory service layer（v0.3 Stage 1 Track M）。
// 把 src/tools/*.ts 的 memory 邏輯收斂到這裡，並補齊：
//   - 冪等三分支（idempotency_key + content_hash）
//   - writer_host 自動填
//   - searchMemories 回 SearchResultEnvelope（含 rankPositions / scores）
//   - deleteByIdempotencyKey（Phase B undo 預留）
//
// 本層不直接 log / 不直接 throw McpError；只 throw service-level error（errors.ts）。
// MCP handler / HTTP handler 負責 map 成外部 protocol 錯誤。

import { createHash } from 'node:crypto';
import {
  eq,
  and,
  desc,
  sql,
  cosineDistance,
  isNotNull,
  count,
  min,
  max,
  type SQL,
  getTableColumns,
} from 'drizzle-orm';

import { projectMemories, type Memory, type NewMemory } from '../db/schema.js';
import { reservedExclusionCondition } from './scope-policy.js';
import { keywordMatchSql } from '../utils/keyword-like.js';
import { parseSourceTimestampMs } from './source-time.js';
import {
  keywordObservationIndexCandidates,
  semanticObservationIndexCandidates,
  type IndexSearchCandidate,
} from './observations.js';
import type {
  DbClient,
  SaveMemoryInput,
  SaveMemoryResult,
  SearchMemoriesInput,
  SearchResultEnvelope,
  MemoryIndexResult,
  SearchMode,
  RankingMeta,
  SearchQueryContext,
  ListMemoriesInput,
} from './types.js';
import { IdempotencyConflictError, InvalidArgumentError, isUniqueViolation } from './errors.js';
import { resolveWriterHost } from '../utils/writer-host.js';
import {
  generateEmbedding,
  generateQueryEmbedding,
  composeEmbeddingText,
  isEmbeddingEnabled,
  mergeEmbeddingPolicyMetadata,
  prepareEmbeddingText,
  type EmbeddingPolicyEvidence,
} from '../utils/embedding.js';
import { embeddingFieldKey, memoryEmbeddingColumn } from '../db/embedding-column.js';

// ---------------------------------------------------------------------------
// ProjectStats（同 src/tools/stats.ts 的 shape，本層重新 export）
// ---------------------------------------------------------------------------

export interface ProjectStats {
  totalMemories: number;
  sessionCount: number;
  decisionCount: number;
  firstMemory: Date | null;
  lastMemory: Date | null;
}

// ---------------------------------------------------------------------------
// 共用工具
// ---------------------------------------------------------------------------

/**
 * content_hash 涵蓋所有 caller-persisted 欄位：
 * sha256(projectId || type || summary || keywords || decisions || nextSteps)。
 *
 * 用途：同 idempotency_key 入庫時檢查 payload 是否一致。若一致 → 真冪等（idempotent=true）；
 * 若不一致 → 丟 IdempotencyConflictError，避免靜默吞 bug。
 *
 * Codex review round 2 finding：hash 若只含 summary/keywords，caller 用同 key
 * 改 decisions 或 nextSteps 會被當「同 payload 回舊 id」，新內容靜默遺失。
 * 修正：把 decisions / nextSteps 一併納入 hash。metadata 不入 hash（客戶端
 * 慣常放 transient 資訊如 timestamps，納入會造成冪等無意義失效）。
 */
function computeContentHash(
  projectId: string,
  type: string,
  summary: string,
  keywords: string[] | undefined,
  decisions: string[] | undefined,
  nextSteps: string[] | undefined
): string {
  const parts = [
    projectId,
    type,
    summary,
    JSON.stringify(keywords ?? []),
    JSON.stringify(decisions ?? []),
    JSON.stringify(nextSteps ?? []),
  ];
  return createHash('sha256').update(parts.join('\n')).digest('hex');
}

// isUniqueViolation 從 errors.ts 共用 import（tasks.ts 也會用）。

// ---------------------------------------------------------------------------
// saveMemory — 冪等三分支
// ---------------------------------------------------------------------------

/**
 * normalize idempotency_key：空字串 / 只含空白 → undefined（不進冪等流程）。
 * 同 tasks 的處理；防止 client 把 '' 當 key 污染 partial-unique index
 * （codex review round 10 P2）。
 */
function normalizeIdempotencyKey(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

const VALID_MEMORY_TYPES: readonly string[] = ['session', 'decision'];
const VALID_SEARCH_MODES: readonly SearchMode[] = ['keyword', 'semantic', 'hybrid'];

/** search / list 的 type filter 若提供須為 session | decision（壞值原本靜默回空結果，#7）。 */
function validateOptionalMemoryType(type: unknown): void {
  if (type === undefined || type === null) return;
  if (typeof type !== 'string' || !VALID_MEMORY_TYPES.includes(type)) {
    throw new InvalidArgumentError('memory type filter 必須為 session | decision', { type });
  }
}

/** keywords/decisions/nextSteps 若提供須為 string[]（壞輸入早拋 INVALID_ARGUMENT，不落 INTERNAL）。 */
function validateOptionalStringArray(value: unknown, field: string): void {
  if (value === undefined || value === null) return;
  if (!Array.isArray(value) || value.some((x) => typeof x !== 'string')) {
    throw new InvalidArgumentError(`${field} 必須為字串陣列`, { field });
  }
}

export async function saveMemory(
  db: DbClient,
  input: SaveMemoryInput
): Promise<SaveMemoryResult> {
  // 輸入驗證（DB 對 type 無 CHECK；handler 直接 cast args.type/summary → service 把關）。
  if (typeof input.type !== 'string' || !VALID_MEMORY_TYPES.includes(input.type)) {
    throw new InvalidArgumentError('memory type 必須為 session | decision', { type: input.type });
  }
  if (typeof input.summary !== 'string' || input.summary.trim().length === 0) {
    throw new InvalidArgumentError('memory summary 不可為空字串', {});
  }
  validateOptionalStringArray(input.keywords, 'keywords');
  validateOptionalStringArray(input.decisions, 'decisions');
  validateOptionalStringArray(input.nextSteps, 'next_steps');

  const writerHost = input.writerHost ?? resolveWriterHost();

  const normalizedKey = normalizeIdempotencyKey(input.idempotencyKey);
  const hasKey = normalizedKey !== undefined;
  const contentHash = hasKey
    ? computeContentHash(
        input.projectId,
        input.type,
        input.summary,
        input.keywords,
        input.decisions,
        input.nextSteps
      )
    : null;

  // 冪等 pre-check：有 key 時先 SELECT，若命中且 hash 一致 → 直接回舊 id，
  // **完全不跑 embedding**（Codex review round 4 P3：避免重試流浪費 embedding API call
  // 與受 transient 失敗影響）。不一致則早期 throw conflict，還省了 embedding + insert 成本。
  // 只認 status='active' 的 row（codex review round 19 P2）：archived row 是 undo 後的
  // 墓碑，不應命中 idempotency hit 讓 caller 拿到已刪除 id；schema 的 partial unique
  // 也改成 WHERE status='active'，allow archive 後同 key 再 save。
  if (hasKey) {
    const preExistingRows = (await db
      .select()
      .from(projectMemories)
      .where(
        and(
          eq(projectMemories.projectId, input.projectId),
          eq(projectMemories.idempotencyKey, normalizedKey!),
          eq(projectMemories.status, 'active')
        )
      )
      .limit(1)) as Memory[];
    const preExisting = preExistingRows[0];
    if (preExisting) {
      if (preExisting.contentHash === contentHash) {
        return {
          id: preExisting.id,
          hasEmbedding: preExisting[embeddingFieldKey()] !== null,
          idempotent: true,
        };
      }
      throw new IdempotencyConflictError(
        'Same idempotency key with different payload',
        {
          idempotencyKey: normalizedKey!,
          existingId: preExisting.id,
        }
      );
    }
    // pre-check miss → fall through 跑完整 insert（需算 embedding）
  }

  // Embedding（失敗不阻擋；在 pre-check miss 之後才算，避免冪等重試時重算）
  let embeddingVec: number[] | null = null;
  let embeddingPolicy: EmbeddingPolicyEvidence | undefined;
  if (isEmbeddingEnabled()) {
    const text = composeEmbeddingText(input.summary, input.keywords, input.decisions);
    const prepared = prepareEmbeddingText(text);
    embeddingVec = await generateEmbedding(prepared.text);
    if (embeddingVec !== null) embeddingPolicy = prepared.evidence;
  }

  const baseValues: NewMemory = {
    projectId: input.projectId,
    projectPath: input.projectPath,
    type: input.type,
    summary: input.summary,
    keywords: input.keywords ?? [],
    decisions: input.decisions ?? [],
    nextSteps: input.nextSteps ?? [],
    [embeddingFieldKey()]: embeddingVec,
    metadata: embeddingPolicy
      ? mergeEmbeddingPolicyMetadata(input.metadata, embeddingPolicy)
      : input.metadata ?? {},
    idempotencyKey: hasKey ? normalizedKey! : null,
    contentHash,
    writerHost,
  };

  try {
    const inserted = (await db
      .insert(projectMemories)
      .values(baseValues)
      .returning({ id: projectMemories.id })) as Array<{ id: string }>;
    return {
      id: inserted[0]!.id,
      hasEmbedding: embeddingVec !== null,
      idempotent: false,
    };
  } catch (err) {
    if (!hasKey || !isUniqueViolation(err, 'project_memories_idempotency_idx')) {
      throw err;
    }
    // Race handler：pre-check miss 但在 embedding + insert 期間有其他 writer 搶先
    // 以同 key insert 了。重查一次比對。
    // 同 pre-check：只認 status='active' row（codex review round 19 P2）；
    // partial unique 已含 status='active' filter，unique violation 即代表有 active row
    // 搶先，撈 active row 比對 hash。
    const existingRows = (await db
      .select()
      .from(projectMemories)
      .where(
        and(
          eq(projectMemories.projectId, input.projectId),
          eq(projectMemories.idempotencyKey, normalizedKey!),
          eq(projectMemories.status, 'active')
        )
      )
      .limit(1)) as Memory[];
    const existing = existingRows[0];
    if (!existing) {
      throw err;
    }
    if (existing.contentHash === contentHash) {
      return {
        id: existing.id,
        hasEmbedding: existing[embeddingFieldKey()] !== null,
        idempotent: true,
      };
    }
    throw new IdempotencyConflictError(
      'Same idempotency key with different payload',
      {
        idempotencyKey: input.idempotencyKey!,
        existingId: existing.id,
      }
    );
  }
}

// ---------------------------------------------------------------------------
// searchMemories — 三 mode + envelope
// ---------------------------------------------------------------------------

interface ScoredSearchItem {
  row: Memory;
  /** 來源 mode 分數：semantic = cosine similarity，hybrid = RRF 合併分數 */
  score: number;
}

// 全專案搜尋（projectId undefined）時排除保留 namespace（隱私邊界方向 2）。
// predicate 抽到 scope-policy.ts 作單一 SoT（Codex A7）——service 與
// scope-probe integration test 共用，防兩邊 SQL 漂移。

/** keyword 路徑的 SELECT 欄位：整列去掉 embedding（向量很大、結果用不到）。 */
function omitEmbedding<T extends Record<string, unknown>>(
  columns: T
): Omit<T, 'embedding' | 'embeddingBgeM3'> {
  const { embedding: _embedding, embeddingBgeM3: _embeddingBgeM3, ...rest } = columns;
  void _embedding;
  void _embeddingBgeM3;
  return rest;
}

/** keyword 命中列＋命中關鍵字比例（1 = 全部關鍵字都命中）。 */
interface KeywordScoredRow {
  row: Memory;
  score: number;
}

async function keywordSearchRows(
  db: DbClient,
  query: string,
  projectId: string | undefined,
  type: string | undefined,
  limit: number,
  excludeReserved: boolean
): Promise<KeywordScoredRow[]> {
  // 2026-10-23 前這裡是「先抓最新 limit×2 筆再在 JS 裡 includes 過濾」，超過幾天前的主題一律查不到
  // （盲測 Q4／Q8 的資料都在 DB，keyword 模式卻 0 筆）。改成 DB 端掃整個範圍：
  // 任一關鍵字命中即算命中（與舊語意一致），排序＝命中關鍵字數多者優先、再最新優先。
  // 做法：子查詢只帶 id／時間／折疊後文字（OFFSET 0 擋 planner pull-up，文字每列只算一次），
  // 排完取前 limit 筆 id，再 join 回原表拿整列——子查詢若帶全部欄位（含向量）實測要 14 秒。
  const conditions: SQL[] = [eq(projectMemories.status, 'active')];
  if (projectId) conditions.push(eq(projectMemories.projectId, projectId));
  if (type) conditions.push(eq(projectMemories.type, type));
  const reserved = reservedExclusionCondition(excludeReserved);
  if (reserved) conditions.push(reserved);
  const base = db
    .select({
      id: projectMemories.id,
      createdAt: projectMemories.createdAt,
      hay: sql<string>`lower(${projectMemories.summary} || ' ' || array_to_string(coalesce(${projectMemories.keywords}, '{}'::text[]), ' '))`.as(
        'hay'
      ),
    })
    .from(projectMemories)
    .where(and(...conditions))
    .offset(sql`0`)
    .as('m');
  const match = keywordMatchSql(sql`${base.hay}`, query);
  const hits = match ? match.hits : sql<number>`1`;
  const total = match ? match.total : 1;
  const top = db
    .select({ id: base.id, hits: hits.as('hits'), createdAt: base.createdAt })
    .from(base)
    .where(match ? match.where : undefined)
    .orderBy(desc(hits), desc(base.createdAt))
    .limit(limit)
    .as('t');

  const rows = (await db
    // 不撈 embedding：keyword 結果用不到，30 筆向量約 600–800 KB，經 SSH tunnel 實測多花 3–7 秒。
    .select({ ...omitEmbedding(getTableColumns(projectMemories)), keywordHits: top.hits })
    .from(projectMemories)
    .innerJoin(top, eq(projectMemories.id, top.id))
    .orderBy(desc(top.hits), desc(projectMemories.createdAt))) as Array<Memory & { keywordHits: number | string }>;
  return rows.map(({ keywordHits, ...row }) => ({
    row: { ...row, embedding: null, embeddingBgeM3: null } as Memory,
    score: Number(keywordHits) / total,
  }));
}

/**
 * 用「已計算好的 query embedding」跑 semantic search。
 * caller 保證 embedding 非 null；null 情況的 downgrade 在 searchMemories 上層處理，
 * 避免本函式回假的 score=0 結果讓 envelope.effectiveMode 說謊。
 */
async function semanticSearchScoredWithEmbedding(
  db: DbClient,
  queryEmbedding: number[],
  projectId: string | undefined,
  type: string | undefined,
  limit: number,
  excludeReserved: boolean
): Promise<ScoredSearchItem[]> {
  const embeddingColumn = memoryEmbeddingColumn();
  const conditions: SQL[] = [
    eq(projectMemories.status, 'active'),
    isNotNull(embeddingColumn),
  ];
  if (projectId) conditions.push(eq(projectMemories.projectId, projectId));
  if (type) conditions.push(eq(projectMemories.type, type));
  const reserved = reservedExclusionCondition(excludeReserved);
  if (reserved) conditions.push(reserved);

  const similarity = sql<number>`1 - (${cosineDistance(embeddingColumn, queryEmbedding)})`;

  const rows = (await db
    .select({
      id: projectMemories.id,
      projectId: projectMemories.projectId,
      projectPath: projectMemories.projectPath,
      type: projectMemories.type,
      summary: projectMemories.summary,
      keywords: projectMemories.keywords,
      decisions: projectMemories.decisions,
      nextSteps: projectMemories.nextSteps,
      // 不撈 embedding：向量很大、搜尋結果用不到（與 keyword 路徑的 omitEmbedding 同理）
      status: projectMemories.status,
      mergedInto: projectMemories.mergedInto,
      idempotencyKey: projectMemories.idempotencyKey,
      contentHash: projectMemories.contentHash,
      writerHost: projectMemories.writerHost,
      metadata: projectMemories.metadata,
      createdAt: projectMemories.createdAt,
      updatedAt: projectMemories.updatedAt,
      similarity,
    })
    .from(projectMemories)
    .where(and(...conditions))
    .orderBy(desc(similarity))
    .limit(limit)) as Array<Memory & { similarity: number }>;

  return rows.map((r) => {
    const { similarity: s, ...row } = r;
    // 與 keyword 路徑一致：沒撈的向量明確給 null，不留 undefined（PR #53 審查 F3）
    return { row: { ...row, embedding: null, embeddingBgeM3: null } as Memory, score: s };
  });
}

async function hybridSearchScoredWithEmbedding(
  db: DbClient,
  query: string,
  queryEmbedding: number[],
  projectId: string | undefined,
  type: string | undefined,
  limit: number,
  excludeReserved: boolean
): Promise<ScoredSearchItem[]> {
  const [keywordRows, semanticItems] = await Promise.all([
    keywordSearchRows(db, query, projectId, type, limit, excludeReserved).then((items) => items.map((i) => i.row)),
    semanticSearchScoredWithEmbedding(db, queryEmbedding, projectId, type, limit, excludeReserved),
  ]);

  const k = 60;
  const combined = new Map<string, { row: Memory; score: number }>();

  keywordRows.forEach((row, rank) => {
    combined.set(row.id, { row, score: 1 / (k + rank + 1) });
  });

  semanticItems.forEach((item, rank) => {
    const rrf = 1 / (k + rank + 1);
    const existing = combined.get(item.row.id);
    if (existing) {
      existing.score += rrf;
    } else {
      combined.set(item.row.id, { row: item.row, score: rrf });
    }
  });

  return Array.from(combined.values())
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}

export async function searchMemories(
  db: DbClient,
  input: SearchMemoriesInput
): Promise<SearchResultEnvelope> {
  // query 型別/空白預檢（#7）：非字串會在 keywordSearchRows 的 query.toLowerCase()
  // 噴 TypeError→INTERNAL；空白 query split 後 keywords=[] 會回「所有 row」（等同無條件
  // dump，配合 blank scope 更危險）。兩者都拒成 INVALID_ARGUMENT。
  if (typeof input.query !== 'string' || input.query.trim().length === 0) {
    throw new InvalidArgumentError('search query 必須為非空字串', {
      query: typeof input.query,
    });
  }
  // mode enum 預檢（#7）：壞值原本靜默降級（embedding 啟用時甚至落到 hybrid 分支）。
  if (input.mode !== undefined && !VALID_SEARCH_MODES.includes(input.mode)) {
    throw new InvalidArgumentError('search mode 必須為 keyword | semantic | hybrid', {
      mode: input.mode,
    });
  }
  validateOptionalMemoryType(input.type);

  const requestedMode: SearchMode = input.mode ?? 'hybrid';
  const limit = input.limit ?? 10;
  const querySurface = input.querySurface ?? 'mcp';

  // limit 非負整數預檢（負數會產出無效 SQL → INTERNAL）。
  if (!Number.isInteger(limit) || limit < 0) {
    throw new InvalidArgumentError('searchMemories: limit 必須為非負整數', { limit });
  }

  // 計算 effectiveMode：
  //   - isEmbeddingEnabled() === false → 直接降 keyword（不浪費 API call）
  //   - requestedMode 是 semantic/hybrid 但 generateQueryEmbedding 失敗 → 也降 keyword
  //   這樣 envelope.effectiveMode 不會謊報（避免 search_feedback.mode 記錯）
  const needsEmbedding = requestedMode !== 'keyword';
  let queryEmbedding: number[] | null = null;
  if (needsEmbedding && isEmbeddingEnabled()) {
    queryEmbedding = await generateQueryEmbedding(input.query);
  }
  const effectiveMode: SearchMode =
    needsEmbedding && queryEmbedding === null ? 'keyword' : requestedMode;

  // 全專案搜尋（未指定 projectId）時排除保留 namespace；admin escape hatch = includeReserved。
  // 與 keyword/semantic helper 的 `if (projectId)` 真值判斷一致：blank（'' / whitespace）
  // 也視為「無 scope」→ 仍排除保留 namespace（codex review P2 defense-in-depth：即使
  // blank id 繞過 applyScopePolicy 正規化直接打到本層，也不會漏排 __personal__）。
  const isScoped = typeof input.projectId === 'string' && input.projectId.trim().length > 0;
  const excludeReserved = !isScoped && !input.includeReserved;

  let results: Memory[];
  let scores: number[] | null;

  if (effectiveMode === 'keyword') {
    results = (await keywordSearchRows(db, input.query, input.projectId, input.type, limit, excludeReserved)).map(
      (item) => item.row
    );
    scores = null;
  } else if (effectiveMode === 'semantic') {
    const items = await semanticSearchScoredWithEmbedding(
      db,
      queryEmbedding!,
      input.projectId,
      input.type,
      limit,
      excludeReserved
    );
    results = items.map((i) => i.row);
    scores = items.map((i) => i.score);
  } else {
    // hybrid：用 RRF 合併 keyword + semantic 來決定排序；但 scores 欄位不存
    // RRF weights（它不是 similarity，與 semantic mode 的 cosine similarity
    // 不可比較，會污染 eval dataset）。hybrid 結果的 scores 一律 null，讓
    // search_feedback.scores 語意一致：semantic 有 similarity、keyword 與
    // hybrid 皆 null（codex review round 14 P2）。
    const items = await hybridSearchScoredWithEmbedding(
      db,
      input.query,
      queryEmbedding!,
      input.projectId,
      input.type,
      limit,
      excludeReserved
    );
    results = items.map((i) => i.row);
    scores = null;
  }

  const rankPositions: number[] = results.map((_, i) => i + 1);
  const rankingMeta: RankingMeta = { rankPositions, scores };

  // 硬性不變量：若 scores 非 null，長度必對齊
  if (scores !== null && scores.length !== results.length) {
    throw new Error(
      `searchMemories envelope invariant broken: scores.length=${scores.length} !== results.length=${results.length}`
    );
  }

  const queryContext: SearchQueryContext = {
    query: input.query,
    requestedMode,
    effectiveMode,
    limit,
    projectId: input.projectId ?? null,
    querySurface,
    filterType: input.type ?? null,
  };

  return {
    results,
    effectiveMode,
    rankingMeta,
    queryContext,
  };
}

export interface SourceWeights {
  manual: number;
  rollup: number;
  observationDecision: number;
  observationAuto: number;
}

export interface SessionRecencyConfig {
  /**
   * Minimum multiplier for the earliest observation in a session group.
   * Latest gets 1.0; linearly interpolated for intermediate positions.
   * Set to 1.0 to disable (no recency adjustment).
   */
  recencyMin: number;
  /**
   * Whether to floor a rollup's weightedScore at the max observation
   * weightedScore within the same session.
   * Set to 0 to disable; any positive value enables.
   */
  rollupFloor: number;
}

export interface WeightedIndexCandidate extends IndexSearchCandidate {
  weightedScore: number;
}

const DEFAULT_SOURCE_WEIGHTS: SourceWeights = {
  manual: 1,
  rollup: 0.85,
  observationDecision: 0.8,
  observationAuto: 0.65,
};

const INDEX_TITLE_MAX_CHARS = 180;

function validateSearchIndexInput(input: SearchMemoriesInput): {
  requestedMode: SearchMode;
  limit: number;
  querySurface: SearchQueryContext['querySurface'];
} {
  if (typeof input.query !== 'string' || input.query.trim().length === 0) {
    throw new InvalidArgumentError('search query 必須為非空字串', {
      query: typeof input.query,
    });
  }
  if (input.mode !== undefined && !VALID_SEARCH_MODES.includes(input.mode)) {
    throw new InvalidArgumentError('search mode 必須為 keyword | semantic | hybrid', {
      mode: input.mode,
    });
  }
  validateOptionalMemoryType(input.type);
  const limit = input.limit ?? 10;
  if (!Number.isInteger(limit) || limit < 0) {
    throw new InvalidArgumentError('searchMemoryIndexes: limit 必須為非負整數', { limit });
  }
  return {
    requestedMode: input.mode ?? 'hybrid',
    limit,
    querySurface: input.querySurface ?? 'mcp',
  };
}

function parseWeightEnv(name: string, fallback: number): number {
  const parsed = Number.parseFloat(process.env[name] ?? '');
  return Number.isNaN(parsed) ? fallback : parsed;
}

function readSourceWeights(): SourceWeights {
  return {
    manual: parseWeightEnv('CC_MEMORY_WEIGHT_MANUAL', DEFAULT_SOURCE_WEIGHTS.manual),
    rollup: parseWeightEnv('CC_MEMORY_WEIGHT_ROLLUP', DEFAULT_SOURCE_WEIGHTS.rollup),
    observationDecision: parseWeightEnv(
      'CC_MEMORY_WEIGHT_OBSERVATION_DECISION',
      DEFAULT_SOURCE_WEIGHTS.observationDecision
    ),
    observationAuto: parseWeightEnv(
      'CC_MEMORY_WEIGHT_OBSERVATION_AUTO',
      DEFAULT_SOURCE_WEIGHTS.observationAuto
    ),
  };
}

const DEFAULT_SESSION_RECENCY: SessionRecencyConfig = {
  recencyMin: 0.9,
  rollupFloor: 1,
};

/**
 * Over-sample multiplier for candidate fetch when session-recency or
 * rollup-floor adjustments are active. Fetching more candidates increases the
 * chance that same-session companions (later observations, rollups) are present
 * in the candidate set before re-ranking. This is best-effort: the companion
 * may still fall outside the over-sampled window.
 */
const SESSION_RECENCY_OVERSAMPLE_K = 3;

/**
 * Hard cap on over-sampled fetch per source（沿用 2026-10-23 前 keyword 路徑 limit×4 的上限；
 * keyword 過濾已改在 SQL 端做，此值只管超額撈取的上限）。
 */
const SESSION_RECENCY_OVERSAMPLE_CAP = 100;

/**
 * Compute the per-source candidate fetch limit.
 *
 * When session-recency or rollup-floor is active, over-sample by K up to CAP
 * to increase the likelihood that same-session companions are in the candidate
 * set. When both are disabled, return the caller's limit unchanged (preserving
 * byte-identical behavior with pre-feature code).
 */
export function candidateFetchLimit(
  limit: number,
  recency: SessionRecencyConfig
): number {
  const active = recency.recencyMin < 1 || recency.rollupFloor > 0;
  if (!active) return limit;
  // 撈取數 = 原 limit + 超額部分；CAP 只限制超額部分，limit 本身永遠不被砍（Codex R2／R3 P2）。
  const excess = Math.min(limit * (SESSION_RECENCY_OVERSAMPLE_K - 1), SESSION_RECENCY_OVERSAMPLE_CAP);
  return limit + excess;
}

export function readSessionRecencyConfig(): SessionRecencyConfig {
  return {
    recencyMin: parseWeightEnv(
      'CC_MEMORY_WEIGHT_SESSION_RECENCY_MIN',
      DEFAULT_SESSION_RECENCY.recencyMin
    ),
    rollupFloor: parseWeightEnv(
      'CC_MEMORY_WEIGHT_ROLLUP_SESSION_FLOOR',
      DEFAULT_SESSION_RECENCY.rollupFloor
    ),
  };
}

/**
 * 前 limit 名保留給 observation 的比例（observation reserve，觀察名額）。
 *
 * rollup 權重 0.85 ＞ auto observation 0.65，加上 rollup floor 讓同 session 的 rollup 永遠不低於
 * 觀察，預設排序下前 10 名常常全是 rollup、0 筆觀察（2026-10-23／10-25 盲測 Q4／Q8 輸題根因：
 * 事實只存在觀察裡，摘要被改寫到只剩尾段）。保留名額讓排名最高的幾筆觀察一定進前 limit。
 * 設 `0` 關閉（回到純加權排序）；上限 1；parse 失敗用預設。
 */
const DEFAULT_OBSERVATION_RESERVE_RATIO = 0.4;

export function readObservationReserveRatio(): number {
  const parsed = parseWeightEnv('CC_MEMORY_SEARCH_OBSERVATION_RESERVE', DEFAULT_OBSERVATION_RESERVE_RATIO);
  if (!Number.isFinite(parsed) || parsed <= 0) return 0;
  return Math.min(parsed, 1);
}

/**
 * 把已排序的候選切到 limit，並保證其中至少有 `ceil(limit × ratio)` 筆 observation
 * （候選裡有那麼多才算）。名額不足時，從 limit 內**排名最低的非觀察項目**開始讓位，
 * 補進 limit 外排名最高的觀察；補進來的觀察接在尾端，limit 內其餘順序不變。
 *
 * - ratio ≤ 0、limit ≤ 0、候選數 ≤ limit（沒有可補的）→ 與 `slice(0, limit)` 完全相同。
 * - 只在候選裡挑，不會額外查 DB；候選有沒有觀察由上游超額撈取決定。
 */
export function applyObservationReserve<T extends IndexSearchCandidate>(
  sorted: readonly T[],
  limit: number,
  ratio: number
): T[] {
  const head = sorted.slice(0, Math.max(limit, 0));
  if (ratio <= 0 || limit <= 0 || sorted.length <= limit) return head;

  const reserve = Math.min(limit, Math.ceil(limit * ratio));
  const isObservation = (candidate: T): boolean => candidate.result.kind === 'observation';
  const inHead = head.filter(isObservation).length;
  if (inHead >= reserve) return head;

  const promoted = sorted.slice(limit).filter(isObservation).slice(0, reserve - inHead);
  if (promoted.length === 0) return head;

  let toDrop = promoted.length;
  const kept: T[] = [];
  for (let i = head.length - 1; i >= 0; i--) {
    const candidate = head[i];
    if (toDrop > 0 && !isObservation(candidate)) {
      toDrop -= 1;
      continue;
    }
    kept.push(candidate);
  }
  kept.reverse();
  return [...kept, ...promoted];
}

function shouldIncludeObservations(): boolean {
  return (process.env.CC_MEMORY_INCLUDE_OBSERVATIONS ?? 'on').trim().toLowerCase() !== 'off';
}

function metadataCapture(memory: Pick<Memory, 'metadata'>): Record<string, unknown> | null {
  const metadata = memory.metadata;
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return null;
  const capture = (metadata as { capture?: unknown }).capture;
  if (!capture || typeof capture !== 'object' || Array.isArray(capture)) return null;
  return capture as Record<string, unknown>;
}

function captureString(capture: Record<string, unknown> | null, key: string): string | null {
  const value = capture?.[key];
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function captureNumber(capture: Record<string, unknown> | null, key: string): number | null {
  const value = capture?.[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function truncateIndexTitle(summary: string): string {
  if (summary.length <= INDEX_TITLE_MAX_CHARS) return summary;
  return `${summary.slice(0, INDEX_TITLE_MAX_CHARS - 3)}...`;
}

/**
 * 記憶的「發生時間」：rollup 優先讀 metadata.capture.occurred_at（對話內容的最後時間，2026-12-10 起由
 * capture worker 寫入；補舊帳時 created_at 是抽取當天），欄位缺漏或壞值才退回 created_at。
 */
export function memoryOccurredAt(memory: Pick<Memory, 'createdAt' | 'metadata'>): Date {
  const occurredAt = parseSourceTimestampMs(metadataCapture(memory)?.occurred_at);
  if (occurredAt !== null) return new Date(occurredAt);
  if (memory.createdAt instanceof Date) return memory.createdAt;
  return new Date(memory.createdAt ?? 0);
}

function memoryIndexResult(memory: Memory): MemoryIndexResult {
  const capture = metadataCapture(memory);
  const kind = capture ? 'rollup' : 'manual';
  return {
    id: memory.id,
    projectId: memory.projectId,
    kind,
    type: memory.type,
    title: truncateIndexTitle(memory.summary),
    subtitle:
      Array.isArray(memory.keywords) && memory.keywords.length > 0
        ? memory.keywords.slice(0, 6).join(', ')
        : null,
    sessionId: kind === 'rollup' ? captureString(capture, 'session_id') : null,
    discoveryTokens: kind === 'rollup' ? captureNumber(capture, 'discovery_tokens') : null,
    occurredAt: memoryOccurredAt(memory),
  };
}

function memorySourceOrder(memory: Memory): number {
  return metadataCapture(memory) ? 1 : 0;
}

async function keywordMemoryIndexCandidates(
  db: DbClient,
  input: SearchMemoriesInput,
  limit: number,
  excludeReserved: boolean
): Promise<IndexSearchCandidate[]> {
  if (limit === 0) return [];
  const rows = await keywordSearchRows(
    db,
    input.query,
    input.projectId,
    input.type,
    limit,
    excludeReserved
  );
  return rows.map(({ row, score }) => ({
    result: memoryIndexResult(row),
    baseScore: score,
    semanticScore: null,
    sourceOrder: memorySourceOrder(row),
  }));
}

async function semanticMemoryIndexCandidates(
  db: DbClient,
  input: SearchMemoriesInput,
  queryEmbedding: number[],
  limit: number,
  excludeReserved: boolean
): Promise<IndexSearchCandidate[]> {
  if (limit === 0) return [];
  const items = await semanticSearchScoredWithEmbedding(
    db,
    queryEmbedding,
    input.projectId,
    input.type,
    limit,
    excludeReserved
  );
  return items.map((item) => ({
    result: memoryIndexResult(item.row),
    baseScore: item.score,
    semanticScore: item.score,
    sourceOrder: memorySourceOrder(item.row),
  }));
}

/**
 * 決定 hybrid RRF（倒數排名融合）的排名分組。
 *
 * RRF 的 rank 取自「所在清單」內的位置。原本 memory 與 observation 串成一條清單，observation
 * 的 rank 從 memory 筆數起算。超額撈取後若仍串成一條，多撈的 memory（含 keyword 路徑
 * 「DB limit 後再文字過濾」讓 memory 從不足 limit 補滿到 limit 的情況）會把 observation 的
 * rank 往後推，系統性壓低 observation（Codex R4 P1／R5 P1）。
 *
 * - 未超額：回單一串接清單，與原行為完全相同（回歸保證）。
 * - 超額中：memory 與 observation 各自成一條清單、各自從 0 起算 rank，彼此不影響。
 */
export function hybridRankLists(
  memoryCandidates: IndexSearchCandidate[],
  observationCandidates: IndexSearchCandidate[],
  overSampling: boolean
): IndexSearchCandidate[][] {
  if (!overSampling) return [[...memoryCandidates, ...observationCandidates]];
  return [memoryCandidates, observationCandidates];
}

/**
 * RRF 融合。`keywordLists`／`semanticLists` 各是一組「各自獨立排名」的清單；
 * 每條清單內的 rank 從 0 起算（見 hybridRankLists）。
 */
function combineIndexHybridCandidates(
  keywordLists: IndexSearchCandidate[][],
  semanticLists: IndexSearchCandidate[][]
): IndexSearchCandidate[] {
  const k = 60;
  const combined = new Map<string, IndexSearchCandidate>();

  for (const list of keywordLists) {
    list.forEach((candidate, rank) => {
      const rrf = 1 / (k + rank + 1);
      const existing = combined.get(candidate.result.id);
      if (existing) {
        existing.baseScore += rrf;
      } else {
        combined.set(candidate.result.id, { ...candidate, baseScore: rrf, semanticScore: null });
      }
    });
  }

  for (const list of semanticLists) {
    list.forEach((candidate, rank) => {
      const rrf = 1 / (k + rank + 1);
      const existing = combined.get(candidate.result.id);
      if (existing) {
        existing.baseScore += rrf;
      } else {
        combined.set(candidate.result.id, { ...candidate, baseScore: rrf, semanticScore: null });
      }
    });
  }

  return Array.from(combined.values());
}

function sourceWeight(candidate: IndexSearchCandidate, weights: SourceWeights): number {
  const result = candidate.result;
  if (result.kind === 'manual') return weights.manual;
  if (result.kind === 'rollup') return weights.rollup;
  return result.type === 'decision' ? weights.observationDecision : weights.observationAuto;
}

/**
 * Apply session-recency multipliers and rollup floor adjustments, then sort.
 *
 * Two post-weighting adjustment passes (both scoped per projectId+sessionId group):
 *
 * 1. **Recency pass** — observations with a non-null sessionId get a linear
 *    multiplier from `recencyMin` (earliest) to `1.0` (latest) based on their
 *    `occurredAt` rank within the group. Ties on `occurredAt` receive the same
 *    multiplier (dense-rank). Rollups and manuals are untouched.
 *
 * 2. **Rollup floor pass** — if a rollup and its observations are both in the
 *    candidate set, the rollup's weightedScore is floored at the maximum
 *    observation weightedScore in that group (after recency). The comparator's
 *    existing sourceOrder tie-break (rollup=1 < observation=2/3) guarantees
 *    that equal scores still place the rollup first.
 *
 * Both passes are no-ops when their respective env value equals the identity
 * value (recencyMin=1.0, rollupFloor=0).
 *
 * **Best-effort caveat**: these adjustments can only operate on candidates
 * already present in the input array. If a same-session companion (later
 * observation, rollup) was not fetched by the upstream query (e.g. because
 * limit was too small), neither mechanism can account for it. The caller
 * should over-sample via `candidateFetchLimit()` to mitigate this, but it
 * is not a hard guarantee.
 */
export function sortWeightedIndexCandidates(
  candidates: IndexSearchCandidate[],
  weights: SourceWeights,
  recency?: SessionRecencyConfig
): WeightedIndexCandidate[] {
  const cfg = recency ?? readSessionRecencyConfig();

  // Step 1: compute initial weightedScore (unchanged from original logic)
  const weighted: WeightedIndexCandidate[] = candidates.map((candidate) => ({
    ...candidate,
    weightedScore: candidate.baseScore * sourceWeight(candidate, weights),
  }));

  // Step 2: session-recency multiplier (observations only, per projectId+sessionId)
  if (cfg.recencyMin < 1) {
    const groups = new Map<string, WeightedIndexCandidate[]>();
    for (const item of weighted) {
      if (item.result.kind !== 'observation' || item.result.sessionId == null) continue;
      const groupKey = `${item.result.projectId}\0${item.result.sessionId}`;
      let group = groups.get(groupKey);
      if (!group) {
        group = [];
        groups.set(groupKey, group);
      }
      group.push(item);
    }

    for (const group of groups.values()) {
      if (group.length <= 1) continue; // single item gets multiplier 1.0

      // Sort copy by occurredAt ascending to assign dense-rank positions
      const sorted = [...group].sort(
        (a, b) => a.result.occurredAt.getTime() - b.result.occurredAt.getTime()
      );

      // Assign dense ranks (same occurredAt → same rank)
      const ranks: number[] = [];
      let currentRank = 0;
      for (let i = 0; i < sorted.length; i++) {
        if (i > 0 && sorted[i].result.occurredAt.getTime() !== sorted[i - 1].result.occurredAt.getTime()) {
          currentRank++;
        }
        ranks.push(currentRank);
      }
      const maxRank = ranks[ranks.length - 1];

      if (maxRank === 0) continue; // all same timestamp, all get 1.0

      for (let i = 0; i < sorted.length; i++) {
        const t = ranks[i] / maxRank; // 0.0 (earliest) → 1.0 (latest)
        const multiplier = cfg.recencyMin + (1 - cfg.recencyMin) * t;
        sorted[i].weightedScore *= multiplier;
      }
    }
  }

  // Step 3: rollup floor (per projectId+sessionId)
  if (cfg.rollupFloor > 0) {
    // Build groups of rollup + observations sharing a session
    const sessionItems = new Map<string, { rollups: WeightedIndexCandidate[]; maxObsScore: number }>();
    for (const item of weighted) {
      const sid = item.result.sessionId;
      if (sid == null) continue;
      const groupKey = `${item.result.projectId}\0${sid}`;
      let entry = sessionItems.get(groupKey);
      if (!entry) {
        entry = { rollups: [], maxObsScore: -Infinity };
        sessionItems.set(groupKey, entry);
      }
      if (item.result.kind === 'rollup') {
        entry.rollups.push(item);
      } else if (item.result.kind === 'observation') {
        entry.maxObsScore = Math.max(entry.maxObsScore, item.weightedScore);
      }
    }

    for (const entry of sessionItems.values()) {
      if (entry.rollups.length === 0 || entry.maxObsScore === -Infinity) continue;
      for (const rollup of entry.rollups) {
        rollup.weightedScore = Math.max(rollup.weightedScore, entry.maxObsScore);
      }
    }
  }

  // Step 4: sort — comparator is identical to the original
  return weighted.sort((a, b) => {
    if (b.weightedScore !== a.weightedScore) return b.weightedScore - a.weightedScore;
    if (a.sourceOrder !== b.sourceOrder) return a.sourceOrder - b.sourceOrder;
    if (b.baseScore !== a.baseScore) return b.baseScore - a.baseScore;
    return b.result.occurredAt.getTime() - a.result.occurredAt.getTime();
  });
}

export async function searchMemoryIndexes(
  db: DbClient,
  input: SearchMemoriesInput
): Promise<SearchResultEnvelope<MemoryIndexResult>> {
  const { requestedMode, limit, querySurface } = validateSearchIndexInput(input);
  const needsEmbedding = requestedMode !== 'keyword';
  let queryEmbedding: number[] | null = null;
  if (needsEmbedding && isEmbeddingEnabled()) {
    queryEmbedding = await generateQueryEmbedding(input.query);
  }
  const effectiveMode: SearchMode =
    needsEmbedding && queryEmbedding === null ? 'keyword' : requestedMode;

  const isScoped = typeof input.projectId === 'string' && input.projectId.trim().length > 0;
  const excludeReserved = !isScoped && !input.includeReserved;
  const includeObservations = shouldIncludeObservations();
  const recency = readSessionRecencyConfig();
  // observations 進不了候選集（旗標關閉、或 type 過濾只有 decision 會命中 observation）時，
  // 兩道調整都不可能生效，維持原 limit（Codex R4 P2／R5 P2）。
  const observationsEligible =
    includeObservations && (input.type === undefined || input.type === null || input.type === 'decision');
  const fetchLimit = observationsEligible ? candidateFetchLimit(limit, recency) : limit;
  const overSampling = fetchLimit > limit;

  let candidates: IndexSearchCandidate[];
  if (effectiveMode === 'keyword') {
    const [memoryCandidates, observationCandidates] = await Promise.all([
      keywordMemoryIndexCandidates(db, input, fetchLimit, excludeReserved),
      includeObservations
        ? keywordObservationIndexCandidates(db, input, fetchLimit, excludeReserved)
        : Promise.resolve([]),
    ]);
    candidates = [...memoryCandidates, ...observationCandidates];
  } else if (effectiveMode === 'semantic') {
    const [memoryCandidates, observationCandidates] = await Promise.all([
      semanticMemoryIndexCandidates(db, input, queryEmbedding!, fetchLimit, excludeReserved),
      includeObservations
        ? semanticObservationIndexCandidates(db, input, queryEmbedding!, fetchLimit, excludeReserved)
        : Promise.resolve([]),
    ]);
    candidates = [...memoryCandidates, ...observationCandidates];
  } else {
    const [
      keywordMemoryCandidates,
      semanticMemoryCandidates,
      keywordObservationCandidates,
      semanticObservationCandidates,
    ] = await Promise.all([
      keywordMemoryIndexCandidates(db, input, fetchLimit, excludeReserved),
      semanticMemoryIndexCandidates(db, input, queryEmbedding!, fetchLimit, excludeReserved),
      includeObservations
        ? keywordObservationIndexCandidates(db, input, fetchLimit, excludeReserved)
        : Promise.resolve([]),
      includeObservations
        ? semanticObservationIndexCandidates(db, input, queryEmbedding!, fetchLimit, excludeReserved)
        : Promise.resolve([]),
    ]);
    candidates = combineIndexHybridCandidates(
      hybridRankLists(keywordMemoryCandidates, keywordObservationCandidates, overSampling),
      hybridRankLists(semanticMemoryCandidates, semanticObservationCandidates, overSampling)
    );
  }

  const weights = readSourceWeights();
  const sorted = applyObservationReserve(
    sortWeightedIndexCandidates(candidates, weights, recency),
    limit,
    readObservationReserveRatio()
  );
  const results = sorted.map((candidate) => candidate.result);
  const scores =
    effectiveMode === 'semantic'
      ? sorted.map((candidate) => candidate.semanticScore ?? candidate.baseScore)
      : null;
  const rankingMeta: RankingMeta = {
    rankPositions: results.map((_, index) => index + 1),
    scores,
  };

  if (scores !== null && scores.length !== results.length) {
    throw new Error(
      `searchMemoryIndexes envelope invariant broken: scores.length=${scores.length} !== results.length=${results.length}`
    );
  }

  return {
    results,
    effectiveMode,
    rankingMeta,
    queryContext: {
      query: input.query,
      requestedMode,
      effectiveMode,
      limit,
      projectId: input.projectId ?? null,
      querySurface,
      filterType: input.type ?? null,
    },
  };
}

// ---------------------------------------------------------------------------
// listMemories / getMemory / deleteMemory / getProjectStats
// ---------------------------------------------------------------------------

export async function listMemories(
  db: DbClient,
  input: ListMemoriesInput
): Promise<Memory[]> {
  const { projectId, type, limit = 20, offset = 0 } = input;

  // limit/offset 非負整數預檢（對齊 listTasks）：Postgres 拒負數會 bubble 成 INTERNAL，
  // pre-check 讓自動 caller 收到 INVALID_ARGUMENT。
  if (!Number.isInteger(limit) || limit < 0) {
    throw new InvalidArgumentError('listMemories: limit 必須為非負整數', { limit });
  }
  if (!Number.isInteger(offset) || offset < 0) {
    throw new InvalidArgumentError('listMemories: offset 必須為非負整數', { offset });
  }
  validateOptionalMemoryType(type); // 壞 type filter 早拋 INVALID_ARGUMENT，不靜默回空結果（#7）

  const conditions: SQL[] = [
    eq(projectMemories.projectId, projectId),
    eq(projectMemories.status, 'active'),
  ];
  if (type) conditions.push(eq(projectMemories.type, type));

  return (await db
    .select()
    .from(projectMemories)
    .where(and(...conditions))
    .orderBy(desc(projectMemories.createdAt))
    .limit(limit)
    .offset(offset)) as Memory[];
}

/**
 * 取單一 memory。若 projectId 提供，須同時屬於該 project，否則回 null
 * （不洩露跨 project 存在性，對齊 task scope guard — codex review round 18 P2）。
 */
export async function getMemory(
  db: DbClient,
  id: string,
  projectId?: string
): Promise<Memory | null> {
  const conditions: SQL[] = [eq(projectMemories.id, id)];
  if (projectId !== undefined) {
    conditions.push(eq(projectMemories.projectId, projectId));
  }
  const rows = (await db
    .select()
    .from(projectMemories)
    .where(conditions.length > 1 ? and(...conditions) : conditions[0])
    .limit(1)) as Memory[];
  return rows[0] ?? null;
}

/**
 * 軟刪除（status='archived'）。若 projectId 提供，只刪該 project 的 row；
 * 找不到時回 false（跨 project delete 嘗試 = 找不到）。codex review round 18 P1。
 * 只對 status='active' 的 row 生效（codex review round 22 P2）：已 archived 的 row
 * 再刪應回 false → MCP handler 回 NOT_FOUND，不讓重複 delete 看起來像 success。
 */
export async function deleteMemory(
  db: DbClient,
  id: string,
  projectId?: string
): Promise<boolean> {
  const conditions: SQL[] = [
    eq(projectMemories.id, id),
    eq(projectMemories.status, 'active'),
  ];
  if (projectId !== undefined) {
    conditions.push(eq(projectMemories.projectId, projectId));
  }
  const result = (await db
    .update(projectMemories)
    .set({ status: 'archived' })
    .where(and(...conditions))
    .returning({ id: projectMemories.id })) as Array<{ id: string }>;
  return result.length > 0;
}

export async function getProjectStats(
  db: DbClient,
  projectId: string
): Promise<ProjectStats> {
  const baseCondition = and(
    eq(projectMemories.projectId, projectId),
    eq(projectMemories.status, 'active')
  );

  const [stats] = (await db
    .select({
      total: count(),
      first: min(projectMemories.createdAt),
      last: max(projectMemories.createdAt),
    })
    .from(projectMemories)
    .where(baseCondition)) as Array<{
    total: number;
    first: Date | null;
    last: Date | null;
  }>;

  const [sessionStats] = (await db
    .select({ count: count() })
    .from(projectMemories)
    .where(
      and(
        eq(projectMemories.projectId, projectId),
        eq(projectMemories.type, 'session'),
        eq(projectMemories.status, 'active')
      )
    )) as Array<{ count: number }>;

  const [decisionStats] = (await db
    .select({ count: count() })
    .from(projectMemories)
    .where(
      and(
        eq(projectMemories.projectId, projectId),
        eq(projectMemories.type, 'decision'),
        eq(projectMemories.status, 'active')
      )
    )) as Array<{ count: number }>;

  return {
    totalMemories: stats?.total ?? 0,
    sessionCount: sessionStats?.count ?? 0,
    decisionCount: decisionStats?.count ?? 0,
    firstMemory: stats?.first ?? null,
    lastMemory: stats?.last ?? null,
  };
}

// ---------------------------------------------------------------------------
// deleteByIdempotencyKey — Phase B undo 預留
// ---------------------------------------------------------------------------

/**
 * 以 idempotency_key 定位近期寫入的記憶並軟刪除。
 *
 * - 僅搜 status='active' 且 created_at > now() - maxAgeSec 秒 的 row。
 * - 找到 → 軟刪除（status='archived'）並回 true。
 * - 找不到（含過期）→ 回 false。
 * - key 為空 / maxAgeSec <= 0 → throw InvalidArgumentError。
 *
 * 用途：Phase B Telegram /undo 指令，使用者想回退最近一次同 key 寫入。
 */
/**
 * 以 (projectId, idempotencyKey) 定位近期寫入的記憶並軟刪除。
 *
 * - 僅搜 status='active' 且 created_at > now() - maxAgeSec 秒，且必屬於指定 project。
 * - 找到 → 軟刪除（status='archived'）並回 true。
 * - 找不到（含過期或跨 project）→ 回 false。
 * - key 為空 / maxAgeSec <= 0 / projectId 為空 → throw InvalidArgumentError。
 *
 * 用途：Phase B Telegram /undo 指令；必須知道 project 才能正確撤銷
 * （codex review round 18 P2：partial unique index 現在 scope by
 *  (project_id, idempotency_key)，沒帶 projectId 會撈到錯 project 的 row）。
 */
export async function deleteByIdempotencyKey(
  db: DbClient,
  projectId: string,
  key: string,
  maxAgeSec: number
): Promise<boolean> {
  if (!projectId || projectId.trim().length === 0) {
    throw new InvalidArgumentError('deleteByIdempotencyKey: projectId must be non-empty');
  }
  if (!key || key.trim().length === 0) {
    throw new InvalidArgumentError('deleteByIdempotencyKey: key must be non-empty');
  }
  if (!Number.isFinite(maxAgeSec) || maxAgeSec <= 0) {
    throw new InvalidArgumentError('deleteByIdempotencyKey: maxAgeSec must be > 0');
  }

  const cutoff = sql`NOW() - (${maxAgeSec}::int * INTERVAL '1 second')`;

  const rows = (await db
    .select({ id: projectMemories.id })
    .from(projectMemories)
    .where(
      and(
        eq(projectMemories.projectId, projectId),
        eq(projectMemories.idempotencyKey, key),
        eq(projectMemories.status, 'active'),
        sql`${projectMemories.createdAt} > ${cutoff}`
      )
    )
    .limit(1)) as Array<{ id: string }>;

  if (rows.length === 0) return false;

  await db
    .update(projectMemories)
    .set({ status: 'archived' })
    .where(eq(projectMemories.id, rows[0].id));

  return true;
}
