// src/services/capture-worker.ts
//
// CC-memory v0.5 M2b capture worker.

import { createHash, randomUUID } from 'node:crypto';
import { chmod, lstat, mkdir, open, readFile, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { homedir, hostname as osHostname } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { sql, type SQL } from 'drizzle-orm';
import {
  CaptureLlmValidationError,
  PRIOR_SUMMARY_MAX_ITEM_CHARS,
  PRIOR_SUMMARY_MAX_ITEMS,
  PRIOR_SUMMARY_MAX_SUMMARY_CHARS,
  estimateDiscoveryTokens,
  formatCaptureLlmDisabledWarning,
  isCaptureLlmDisabled,
  parseCaptureLlmExtraction,
  toFailureCategory,
  toWorkerAction,
  type CaptureLlmAdapter,
  type CaptureLlmExtraction,
  type CaptureLlmObservation,
  type CaptureLlmRawResponse,
  type CapturePriorSummary,
  type FailureCategory,
} from './capture-llm.js';
import type { DbClient } from './types.js';
import {
  composeEmbeddingText,
  composeObservationEmbeddingText,
  generateEmbedding as defaultGenerateEmbedding,
  mergeEmbeddingPolicyMetadata,
  prepareEmbeddingText,
  type EmbeddingPolicyEvidence,
} from '../utils/embedding.js';
import { isEmbeddingConfigured } from '../utils/embedding-provider.js';
import { embeddingColumnSql, inactiveEmbeddingColumnSql } from '../db/embedding-column.js';
import { resolveWriterHost } from '../utils/writer-host.js';
import { sweepOrphanedSandboxStaging } from './codex-sandbox.js';
import { resolveProjectId } from './projects.js';
import { decodeSpoolSegment } from './capture-spool.js';
import { enrollFinalization, finalizeMarkerPath, finalizeQuietMs, finalizeSession, hasCloseMarker, runFinalizers } from './session-finalize.js';
import { isSummaryDegraded, mergeGuardPending } from './summary-guard.js';
import { readCompressedTranscript, readTranscriptSource } from './transcript-source.js';
import { captureMaxWindowBytes, splitTranscriptRange, type TranscriptChunk } from './transcript-window.js';
import { parseSourceTimestampMs, planWindowObservedAt, resolveWindowSourceTimes } from './source-time.js';

const DEFAULT_SPOOL_DIR = join(homedir(), '.cache', 'cc-memory', 'spool');
const DEFAULT_SPOOL_MAX_MB = 500;
const PROMPT_TOO_LONG_RETRY_MIN_BYTES = 1024;
const LLM_CALL_SETTLE_RESERVE_MS = 15_000;
const SANDBOX_STAGING_SWEEP_AGE_MS = 60 * 60 * 1000;
// 注入污染防線 marker：SessionStart 注入內容帶 `source=cc-memory-inject`，
// 其字串子集為此常數；transcript 內含此字串的行整行排除，不送 LLM 抽取。
const INJECTION_MARKER = 'cc-memory-inject';
const RAW_LLM_OUTPUT_LIMIT = 2048;
const ROTATE_SIZE_BYTES = 10 * 1024 * 1024;
const ROTATE_IDLE_MS = 24 * 60 * 60 * 1000;
const DEFAULT_SPOOL_LOCK_STALE_MS = 10 * 60 * 1000;
const TRANSCRIPT_SOURCE_UNAVAILABLE_CODE = 'TRANSCRIPT_SOURCE_UNAVAILABLE';
const TRANSCRIPT_SOURCE_UNAVAILABLE_HASH = sha256(TRANSCRIPT_SOURCE_UNAVAILABLE_CODE);
const MALFORMED_JSON_RETRY_PROMPT_PREFIX =
  'Previous output was not valid JSON. Output JSON only; the first character must be `{` and the last character must be `}`. Do not include markdown, code fences, or commentary.';

class CaptureSourceUnavailableError extends Error {
  readonly code = TRANSCRIPT_SOURCE_UNAVAILABLE_CODE;

  constructor() {
    super('transcript source unavailable or shorter than captured boundary');
    this.name = 'CaptureSourceUnavailableError';
  }
}

export interface CaptureWorkerResult {
  processed: number;
  skipped: number;
  failed: number;
  deadLettered: number;
  rateLimited: number;
  malformed: number;
  blocked: number;
  parked: number;
  yielded: number;
  held: number;
  embeddingFailed: number;
  transcriptMissing: number;
  llmRetries: number;
  observationsWritten: number;
  rollupsWritten: number;
  // Telemetry fields (D1b)
  primaryProvider: string;
  primarySuccess: number;
  fallbackSuccess: number;
  fallbackFailed: number;
  fatalError: string | null;
  // Capacity fields (Phase 6)
  spoolBytes: number;
  spoolCapPct: number;
  windows: number;
  // 失敗原因分類：fail-timeout／fail-parse／fail-other 以「LLM 呼叫失敗次數」計；
  // fail-db＝DB 寫入失敗窗口數；fail-other 另含 session 例外與收尾失敗
  failTimeout: number;
  failParse: number;
  failDb: number;
  failOther: number;
}

export interface CaptureWorkerOptions {
  db: DbClient;
  env?: Record<string, string | undefined>;
  llm: CaptureLlmAdapter;
  dbHealthCheck?: (db: DbClient) => Promise<boolean>;
  now?: () => Date;
  nowMs?: () => number;
  writerHost?: string;
  generateEmbedding?: (text: string) => Promise<number[] | null>;
  stdout?: { write(chunk: string): unknown };
  stateWriter?: CaptureStateWriter;
}

export interface SpoolSession {
  projectDir: string;
  projectIdFromPath: string;
  sessionIdFromPath: string;
  path: string;
  /** spool 檔 mtime（毫秒）；fresh-first 排序依據。 */
  mtimeMs: number;
}

interface SpoolRecord {
  session_id?: unknown;
  project_id?: unknown;
  tool_name?: unknown;
  timestamp?: unknown;
  transcript_path?: unknown;
  transcript_offset?: unknown;
  hwm_offset?: unknown;
}

interface CaptureWindow {
  spool: SpoolSession;
  records: SpoolRecord[];
  projectId: string;
  sessionId: string;
  transcriptPath: string | null;
  transcript: string;
  spoolOffsetStart: number;
  spoolOffsetEnd: number;
  hwmOffsetStart: number;
  hwmOffsetEnd: number;
  processingTime: Date;
  observedAtOffset?: number;
}

interface CaptureMetadata {
  version: '0.5';
  session_id: string;
  observation_ids: string[];
  model: string;
  spool_offsets: Array<{ start: number; end: number }>;
  transcript_sources: TranscriptSourceRange[];
  summarize_count: number;
  discovery_tokens: number;
  empty_observation_windows: Array<{
    start: number;
    end: number;
    reason: 'no_high_value_observations';
  }>;
  /** Number of windows where the summary guard kept the prior summary due to degradation. */
  summary_guard_kept?: number;
  /** Rejected session_summary from the most recent guarded window, awaiting merge. Cleared on a non-guarded write. Object form since R4; old string form is read as {summary: <string>, decisions: [], next_steps: []}. */
  summary_guard_pending?: SummaryGuardPending;
  /**
   * 這場對話目前最晚的有效對話內容時間（ISO，2026-12-10 起）。不等於最後一筆觀察的 observed_at：
   * 新窗口為了保序接在舊列後面時，兩者可以差很多。只由對話內容時間更新、只往後；
   * memoryOccurredAt() 優先讀它。舊 rollup 沒有此欄位。
   */
  occurred_at?: string;
}

/** The shape stored in metadata.capture.summary_guard_pending. */
interface SummaryGuardPending {
  summary: string;
  decisions: string[];
  next_steps: string[];
}

interface RollupRow {
  id: string;
  metadata: unknown;
}

interface WriteWindowResult {
  observationsWritten: number;
  rollupsWritten: number;
  embeddingFailed: number;
  replayed?: boolean;
}

const DEFAULT_TICK_BUDGET_MS = 240_000;
const DEFAULT_RETRY_MIN_INTERVAL_MS = 1_800_000;
/** fresh-first：spool 檔在此窗口內有動的 session 優先處理（新到舊）；0 = 停用、回到純路徑輪流。 */
const DEFAULT_FRESH_WINDOW_MS = 72 * 60 * 60 * 1000;
/** quiet period 預設關閉（0）；正式 unit 另設（2026-09-12 使用者拍板 2 小時）。 */
const DEFAULT_QUIET_PERIOD_MS = 0;
const RETRY_MAX_ATTEMPTS = 5;

export interface RetryEntry {
  attempts: number;
  lastErrorClass: string;
  firstSeenIso: string;
  lastAttemptIso: string;
}

export type RetryState = Record<string, RetryEntry>;

export interface TranscriptCheckpoint {
  checkpoint: number;
}

export interface CaptureRetryEntry extends RetryEntry {
  pathHash: string;
  start: number;
  end: number;
  contentHash: string;
  blockedAttempts?: number;
  lastBlockedAtIso?: string;
  blockedReason?: string;
  pendingRetryProvider?: string;
}

export interface CaptureSplitHint {
  pathHash: string;
  start: number;
  end: number;
  contentHash: string;
}

export interface CaptureStateV2 {
  version: 2;
  spool: {
    generation: string;
    cursor: number;
  };
  transcripts: Record<string, TranscriptCheckpoint>;
  retries: Record<string, CaptureRetryEntry>;
  splitHints: Record<string, CaptureSplitHint>;
  /**
   * 此 spool 檔已確認的 project_id（2026-09-03 T1）：第一個含 event 的 snapshot 決定後持久化，
   * 之後的 snapshot（尤其 sentinel-only，沒有 project_id／timestamp）直接沿用，不再靠目錄名解碼
   * 或重讀 transcript。舊 state 檔沒有此欄位 → undefined。
   */
  projectId?: string;
}

export type CaptureStateWriter = (path: string, state: CaptureStateV2) => Promise<void>;

function clearCoveredEntries(
  state: CaptureStateV2,
  pathHash: string,
  checkpoint: number
): boolean {
  let changed = false;
  for (const [key, retry] of Object.entries(state.retries)) {
    if (retry.pathHash === pathHash && retry.end <= checkpoint) {
      delete state.retries[key];
      changed = true;
    }
  }
  for (const [key, hint] of Object.entries(state.splitHints)) {
    if (hint.pathHash === pathHash && hint.end <= checkpoint) {
      delete state.splitHints[key];
      changed = true;
    }
  }
  return changed;
}

function clearAllCoveredEntries(state: CaptureStateV2): boolean {
  let changed = false;
  for (const [pathHash, transcript] of Object.entries(state.transcripts)) {
    changed = clearCoveredEntries(state, pathHash, transcript.checkpoint) || changed;
  }
  return changed;
}

interface TranscriptSourceRange {
  path_hash: string;
  start: number;
  end: number;
}

interface ParsedSpoolResult {
  records: SpoolRecord[];
  malformedCount: number;
  lineOffsets: Array<{ start: number; end: number }>;
}

function emptyResult(): CaptureWorkerResult {
  return {
    processed: 0,
    skipped: 0,
    failed: 0,
    deadLettered: 0,
    rateLimited: 0,
    malformed: 0,
    blocked: 0,
    parked: 0,
    yielded: 0,
    held: 0,
    embeddingFailed: 0,
    transcriptMissing: 0,
    llmRetries: 0,
    observationsWritten: 0,
    rollupsWritten: 0,
    primaryProvider: '',
    primarySuccess: 0,
    fallbackSuccess: 0,
    fallbackFailed: 0,
    fatalError: null,
    spoolBytes: 0,
    spoolCapPct: 0,
    windows: 0,
    failTimeout: 0,
    failParse: 0,
    failDb: 0,
    failOther: 0,
  };
}

// 每次 LLM 呼叫失敗依原因記一次（含之後會重試、切窗或暫停的）；rate-limited／disabled 已有自己的計數，不重複記
function countLlmFailure(result: CaptureWorkerResult, category: FailureCategory): void {
  if (category === 'rate-limited' || category === 'disabled') return;
  if (category === 'timeout') result.failTimeout += 1;
  else if (category === 'malformed' || category === 'schema-invalid') result.failParse += 1;
  else result.failOther += 1;
}

function spoolRoot(env: Record<string, string | undefined>): string {
  const configured = env.CC_MEMORY_SPOOL_DIR?.trim();
  return resolve(configured && configured.length > 0 ? configured : DEFAULT_SPOOL_DIR);
}

function hwmPathFor(spoolPath: string): string {
  return spoolPath.replace(/\.jsonl$/, '.hwm');
}

function statePathFor(spoolPath: string): string {
  return spoolPath.replace(/\.jsonl$/, '.capture-state.json');
}

function lockPathFor(spoolPath: string): string {
  return `${spoolPath}.lock`;
}

function parsePositiveIntegerEnv(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === '') return fallback;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function vectorLiteral(embedding: number[] | null): string | null {
  if (!embedding || embedding.length === 0) return null;
  return `[${embedding.join(',')}]`;
}

function sha256(input: string | Buffer): string {
  return createHash('sha256').update(input).digest('hex');
}

function contentHash(parts: unknown[]): string {
  return sha256(JSON.stringify(parts));
}

async function executeRows<T>(db: DbClient, query: SQL): Promise<T[]> {
  const result = await db.execute(query);
  if (Array.isArray(result)) return result as T[];
  if (result && typeof result === 'object' && Array.isArray((result as { rows?: unknown }).rows)) {
    return (result as { rows: T[] }).rows;
  }
  return [];
}

async function readHwm(path: string): Promise<number> {
  try {
    const raw = (await readFile(path, 'utf8')).trim();
    const parsed = Number.parseInt(raw, 10);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
  } catch {
    return 0;
  }
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function parseCaptureState(raw: string, path: string): CaptureStateV2 {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error(`CAPTURE_STATE_CORRUPT: invalid JSON at ${basename(path)}`);
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`CAPTURE_STATE_CORRUPT: invalid root at ${basename(path)}`);
  }
  const record = value as Partial<CaptureStateV2>;
  if (
    record.version !== 2 ||
    !record.spool ||
    typeof record.spool !== 'object' ||
    typeof record.spool.generation !== 'string' ||
    record.spool.generation.length === 0 ||
    !isNonNegativeInteger(record.spool.cursor) ||
    !record.transcripts ||
    typeof record.transcripts !== 'object' ||
    Array.isArray(record.transcripts) ||
    !record.retries ||
    typeof record.retries !== 'object' ||
    Array.isArray(record.retries)
  ) {
    throw new Error(`CAPTURE_STATE_CORRUPT: invalid shape at ${basename(path)}`);
  }

  const transcripts: Record<string, TranscriptCheckpoint> = {};
  for (const [pathHash, checkpoint] of Object.entries(record.transcripts)) {
    if (
      !/^[a-f0-9]{64}$/.test(pathHash) ||
      !checkpoint ||
      typeof checkpoint !== 'object' ||
      !isNonNegativeInteger((checkpoint as TranscriptCheckpoint).checkpoint)
    ) {
      throw new Error(`CAPTURE_STATE_CORRUPT: invalid checkpoint at ${basename(path)}`);
    }
    transcripts[pathHash] = { checkpoint: (checkpoint as TranscriptCheckpoint).checkpoint };
  }

  const retries: Record<string, CaptureRetryEntry> = {};
  for (const [key, retry] of Object.entries(record.retries)) {
    if (
      !retry ||
      typeof retry !== 'object' ||
      !isNonNegativeInteger((retry as CaptureRetryEntry).attempts) ||
      typeof (retry as CaptureRetryEntry).lastErrorClass !== 'string' ||
      typeof (retry as CaptureRetryEntry).firstSeenIso !== 'string' ||
      typeof (retry as CaptureRetryEntry).lastAttemptIso !== 'string' ||
      !/^[a-f0-9]{64}$/.test((retry as CaptureRetryEntry).pathHash) ||
      !isNonNegativeInteger((retry as CaptureRetryEntry).start) ||
      !isNonNegativeInteger((retry as CaptureRetryEntry).end) ||
      (retry as CaptureRetryEntry).end < (retry as CaptureRetryEntry).start ||
      !/^[a-f0-9]{64}$/.test((retry as CaptureRetryEntry).contentHash)
    ) {
      throw new Error(`CAPTURE_STATE_CORRUPT: invalid retry entry at ${basename(path)}`);
    }
    const parsed: CaptureRetryEntry = { ...(retry as CaptureRetryEntry) };
    // Backward-compatible defaults for blocked fields (added in Phase 1)
    if (parsed.blockedAttempts === undefined) parsed.blockedAttempts = 0;
    if (parsed.lastBlockedAtIso === undefined) parsed.lastBlockedAtIso = '';
    if (parsed.blockedReason === undefined) parsed.blockedReason = '';
    retries[key] = parsed;
  }

  const splitHints: Record<string, CaptureSplitHint> = {};
  if (record.splitHints !== undefined) {
    if (typeof record.splitHints !== 'object' || Array.isArray(record.splitHints)) {
      throw new Error(`CAPTURE_STATE_CORRUPT: invalid split hints at ${basename(path)}`);
    }
    for (const [key, hint] of Object.entries(record.splitHints)) {
      if (
        !hint ||
        typeof hint !== 'object' ||
        !/^[a-f0-9]{64}$/.test((hint as CaptureSplitHint).pathHash) ||
        !isNonNegativeInteger((hint as CaptureSplitHint).start) ||
        !isNonNegativeInteger((hint as CaptureSplitHint).end) ||
        (hint as CaptureSplitHint).end < (hint as CaptureSplitHint).start ||
        !/^[a-f0-9]{64}$/.test((hint as CaptureSplitHint).contentHash)
      ) {
        throw new Error(`CAPTURE_STATE_CORRUPT: invalid split hint at ${basename(path)}`);
      }
      splitHints[key] = { ...(hint as CaptureSplitHint) };
    }
  }

  let projectId: string | undefined;
  if (record.projectId !== undefined) {
    if (typeof record.projectId !== 'string' || record.projectId.length === 0) {
      throw new Error(`CAPTURE_STATE_CORRUPT: invalid projectId at ${basename(path)}`);
    }
    projectId = record.projectId;
  }

  return {
    version: 2,
    ...(projectId === undefined ? {} : { projectId }),
    spool: {
      generation: record.spool.generation,
      cursor: record.spool.cursor,
    },
    transcripts,
    retries,
    splitHints,
  };
}

export async function writeCaptureStateAtomically(
  path: string,
  state: CaptureStateV2
): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp`;
  await writeFile(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
  await chmod(tmp, 0o600);
  await rename(tmp, path);
  await chmod(path, 0o600);
}

async function archiveLegacyFile(path: string, suffix: string): Promise<void> {
  let target = `${path}.${suffix}.legacy`;
  if (await stat(target).then(() => true).catch(() => false)) {
    target = `${target}.${randomUUID()}`;
  }
  try {
    await rename(path, target);
  } catch (error) {
    if (error && typeof error === 'object' && (error as { code?: string }).code === 'ENOENT') {
      return;
    }
    throw error;
  }
}

async function archiveLegacySidecars(root: string, nowMs: number): Promise<void> {
  const projects = await readdir(root, { withFileTypes: true }).catch(() => []);
  for (const project of projects) {
    if (!project.isDirectory() || project.name === '.dead') continue;
    const projectDir = join(root, project.name);
    const files = await readdir(projectDir, { withFileTypes: true }).catch(() => []);
    const names = new Set(files.filter((file) => file.isFile()).map((file) => file.name));
    for (const file of files) {
      if (!file.isFile()) continue;
      if (file.name.endsWith('.retry.json')) {
        await archiveLegacyFile(join(projectDir, file.name), `v1-${nowMs}`);
      } else if (
        file.name.endsWith('.hwm') &&
        !names.has(file.name.replace(/\.hwm$/, '.jsonl'))
      ) {
        await archiveLegacyFile(join(projectDir, file.name), `orphan-v1-${nowMs}`);
      }
    }
  }
}

function transcriptBoundary(record: SpoolRecord): number | null {
  if (isNonNegativeInteger(record.transcript_offset)) return record.transcript_offset;
  if (isNonNegativeInteger(record.hwm_offset)) return record.hwm_offset;
  return null;
}

async function loadOrMigrateCaptureState(input: {
  spool: SpoolSession;
  buffer: Buffer;
  snapshotSize: number;
  nowMs: number;
  writer: CaptureStateWriter;
}): Promise<CaptureStateV2> {
  const statePath = statePathFor(input.spool.path);
  try {
    const state = parseCaptureState(await readFile(statePath, 'utf8'), statePath);
    const suffix = `v1-${input.nowMs}`;
    await archiveLegacyFile(hwmPathFor(input.spool.path), suffix);
    await archiveLegacyFile(retryPathFor(input.spool.path), suffix);
    return state;
  } catch (error) {
    if (!error || typeof error !== 'object' || (error as { code?: string }).code !== 'ENOENT') {
      throw error;
    }
  }

  const legacyHwm = Math.min(await readHwm(hwmPathFor(input.spool.path)), input.snapshotSize);
  const transcripts: Record<string, TranscriptCheckpoint> = {};
  const consumed = readSpoolBuffer(input.buffer, 0, legacyHwm);
  if (consumed) {
    for (const record of consumed.records) {
      if (typeof record.transcript_path !== 'string' || record.transcript_path.length === 0) continue;
      const boundary = transcriptBoundary(record);
      if (boundary === null) continue;
      transcripts[sha256(record.transcript_path)] = { checkpoint: boundary };
    }
  }

  const state: CaptureStateV2 = {
    version: 2,
    spool: {
      generation: randomUUID(),
      cursor: consumed?.safeEnd ?? 0,
    },
    transcripts,
    retries: {},
    splitHints: {},
  };
  await input.writer(statePath, state);
  const suffix = `v1-${input.nowMs}`;
  await archiveLegacyFile(hwmPathFor(input.spool.path), suffix);
  await archiveLegacyFile(retryPathFor(input.spool.path), suffix);
  return state;
}

function spoolLockStaleMs(env: Record<string, string | undefined>): number {
  return parsePositiveIntegerEnv(env.CC_MEMORY_SPOOL_LOCK_STALE_MS, DEFAULT_SPOOL_LOCK_STALE_MS);
}

interface LockPayload {
  pid: number;
  host: string;
  token: string;
  acquiredAtIso: string;
}

async function acquireSpoolLock(
  spoolPath: string,
  input: { env: Record<string, string | undefined>; nowMs?: number }
): Promise<(() => Promise<void>) | null> {
  const lockP = lockPathFor(spoolPath);
  const token = createHash('sha256').update(`${process.pid}-${Date.now()}-${Math.random()}`).digest('hex').slice(0, 16);
  const payload: LockPayload = {
    pid: process.pid,
    host: osHostname(),
    token,
    acquiredAtIso: new Date(input.nowMs ?? Date.now()).toISOString(),
  };
  const payloadStr = JSON.stringify(payload);

  const tryCreate = async (): Promise<(() => Promise<void>) | null> => {
    try {
      const handle = await open(lockP, 'wx', 0o600);
      await handle.writeFile(payloadStr, 'utf8');
      await handle.close();
      await chmod(lockP, 0o600);
      return async () => {
        try {
          const content = await readFile(lockP, 'utf8');
          const existing = JSON.parse(content) as LockPayload;
          if (existing.token === token) {
            await unlink(lockP).catch(() => undefined);
          }
        } catch {
          // lock file gone or unreadable — nothing to release
        }
      };
    } catch (error) {
      if (error && typeof error === 'object' && (error as { code?: string }).code === 'EEXIST') {
        return null;
      }
      throw error;
    }
  };

  const acquired = await tryCreate();
  if (acquired) return acquired;

  // Stale lock recovery: only reclaim if mtime exceeds threshold.
  // Live-process mutual exclusion is guaranteed by the external process-level flock
  // (hermes wrapper / systemd ExecStart both use ~/.cache/cc-memory/auto-capture-run.lock).
  // This stale recovery only cleans up crash remnants.
  const info = await stat(lockP).catch(() => null);
  if (!info) return tryCreate();
  const ageMs = (input.nowMs ?? Date.now()) - info.mtimeMs;
  if (ageMs <= spoolLockStaleMs(input.env)) {
    return null;
  }

  await unlink(lockP).catch(() => undefined);
  return tryCreate();
}

async function totalSpoolBytes(root: string): Promise<number> {
  async function walk(path: string): Promise<number> {
    let total = 0;
    let entries;
    try {
      entries = await readdir(path, { withFileTypes: true });
    } catch {
      return 0;
    }
    for (const entry of entries) {
      const full = join(path, entry.name);
      if (entry.isDirectory()) {
        total += await walk(full);
      } else if (entry.isFile()) {
        total += (await stat(full)).size;
      }
    }
    return total;
  }
  return walk(root);
}

function spoolMaxBytes(env: Record<string, string | undefined>): number {
  const parsed = Number.parseFloat(env.CC_MEMORY_SPOOL_MAX_MB ?? '');
  const mb = Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_SPOOL_MAX_MB;
  return mb * 1024 * 1024;
}

function captureMaxSessionsPerTick(env: Record<string, string | undefined>): number {
  return parsePositiveIntegerEnv(env.CC_CAPTURE_MAX_SESSIONS_PER_TICK, Number.MAX_SAFE_INTEGER);
}

function captureRetryMinIntervalMs(env: Record<string, string | undefined>): number {
  const raw = env.CC_CAPTURE_RETRY_MIN_INTERVAL_MS?.trim();
  if (raw === '0') return 0;
  return parsePositiveIntegerEnv(raw, DEFAULT_RETRY_MIN_INTERVAL_MS);
}

function captureMaxWindowsPerTick(env: Record<string, string | undefined>): number {
  return parsePositiveIntegerEnv(env.CC_CAPTURE_MAX_WINDOWS_PER_TICK, Number.MAX_SAFE_INTEGER);
}

function captureFreshWindowMs(env: Record<string, string | undefined>): number {
  const raw = env.CC_CAPTURE_FRESH_WINDOW_MS?.trim();
  if (raw === '0') return 0;
  return parsePositiveIntegerEnv(raw, DEFAULT_FRESH_WINDOW_MS);
}

/**
 * quiet period（靜默期）：spool 檔在這段時間內還有動的 session 視為「還在聊」，本 tick 不處理。
 * 目的：邊聊邊抓會把 transcript 切成很多小窗（近 6 天平均 39 KB／窗，上限 256 KB），
 * 等 session 停下來再抓，窗口塞滿、LLM 呼叫次數降 3–5 倍。0 = 關閉（舊行為）。
 */
export function captureQuietPeriodMs(env: Record<string, string | undefined>): number {
  const raw = env.CC_CAPTURE_QUIET_PERIOD_MS?.trim();
  if (raw === '0') return 0;
  return parsePositiveIntegerEnv(raw, DEFAULT_QUIET_PERIOD_MS);
}

export function isCaptureRetryHeld(
  entry: Pick<RetryEntry, 'attempts' | 'lastAttemptIso'> &
    Partial<Pick<CaptureRetryEntry, 'blockedAttempts' | 'lastBlockedAtIso'>> | undefined,
  nowMs: number,
  minIntervalMs: number
): boolean {
  if (!entry || minIntervalMs <= 0) return false;
  // Check terminal retry hold
  if (entry.attempts >= 1) {
    const lastAttemptMs = Date.parse(entry.lastAttemptIso);
    if (Number.isFinite(lastAttemptMs) && lastAttemptMs <= nowMs && nowMs - lastAttemptMs < minIntervalMs) {
      return true;
    }
  }
  // Check blocked hold
  const blockedAttempts = (entry as Partial<CaptureRetryEntry>).blockedAttempts ?? 0;
  const lastBlockedAtIso = (entry as Partial<CaptureRetryEntry>).lastBlockedAtIso;
  if (blockedAttempts >= 1 && typeof lastBlockedAtIso === 'string') {
    const lastBlockedMs = Date.parse(lastBlockedAtIso);
    if (Number.isFinite(lastBlockedMs) && lastBlockedMs <= nowMs && nowMs - lastBlockedMs < minIntervalMs) {
      return true;
    }
  }
  return false;
}

function llmCallBudgetReserveMs(
  llm: Pick<CaptureLlmAdapter, 'worstCaseCallBudgetMs' | 'worstCaseCallBudgetMsFor'>,
  forceProvider?: string,
): number {
  const budgetMs = forceProvider && llm.worstCaseCallBudgetMsFor
    ? llm.worstCaseCallBudgetMsFor(forceProvider)
    : llm.worstCaseCallBudgetMs;
  if (budgetMs <= 0) return 0;
  return budgetMs + LLM_CALL_SETTLE_RESERVE_MS;
}

async function listSpoolSessions(root: string): Promise<SpoolSession[]> {
  let projectDirs;
  try {
    projectDirs = await readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }

  const sessions: SpoolSession[] = [];
  for (const projectEntry of projectDirs) {
    if (!projectEntry.isDirectory() || projectEntry.name === '.dead') continue;
    const projectDir = join(root, projectEntry.name);
    const files = await readdir(projectDir, { withFileTypes: true }).catch(() => []);
    for (const file of files) {
      if (!file.isFile() || !file.name.endsWith('.jsonl')) continue;
      const path = join(projectDir, file.name);
      let mtimeMs = 0;
      try {
        mtimeMs = (await stat(path)).mtimeMs;
      } catch {
        continue; // 列目錄與 stat 之間被 rotate／刪除 → 本 tick 略過
      }
      sessions.push({
        projectDir,
        projectIdFromPath: decodeSpoolSegment(projectEntry.name),
        sessionIdFromPath: basename(file.name, '.jsonl'),
        path,
        mtimeMs,
      });
    }
  }
  return sessions.sort((a, b) => a.path.localeCompare(b.path));
}

function parseSpoolRecords(buffer: Buffer): ParsedSpoolResult {
  const text = buffer.toString('utf8');
  const records: SpoolRecord[] = [];
  const lineOffsets: Array<{ start: number; end: number }> = [];
  let malformedCount = 0;
  let bytePos = 0;

  for (const line of text.split('\n')) {
    const lineBytes = Buffer.byteLength(line, 'utf8');
    const lineEnd = bytePos + lineBytes + 1;
    if (line.trim().length === 0) {
      bytePos = lineEnd;
      continue;
    }
    try {
      const parsed = JSON.parse(line) as SpoolRecord;
      records.push(parsed);
      lineOffsets.push({ start: bytePos, end: lineEnd });
    } catch {
      malformedCount += 1;
    }
    bytePos = lineEnd;
  }
  return { records, malformedCount, lineOffsets };
}

/**
 * DB 寫入錯誤的安全摘要：類別名＋（有的話）PG error code＋訊息首行去掉 `params:` 之後的內容、截 200 字。
 * drizzle/postgres-js 的錯誤訊息會附完整 query 與參數（含 observation 文字），不能原樣進 journal。
 */
export function summarizeDbWriteError(error: unknown): string {
  const name = error instanceof Error ? error.name : typeof error;
  const withCode = error as { code?: unknown; cause?: { code?: unknown } };
  const code = typeof withCode?.code === 'string' ? withCode.code
    : typeof withCode?.cause?.code === 'string' ? withCode.cause.code : null;
  const raw = error instanceof Error ? error.message : String(error);
  const firstLine = raw.split('\n')[0] ?? '';
  const beforeParams = firstLine.split(/params:/i)[0].trim();
  const summary = beforeParams.slice(0, 200);
  return `${name}${code ? ` code=${code}` : ''}: ${summary}`;
}

function firstString(records: SpoolRecord[], key: keyof SpoolRecord): string | null {
  for (const record of records) {
    const value = record[key];
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return null;
}

// ---------------------------------------------------------------------------
// T1（2026-09-03）：舊 hook 時代 backlog 的 project_id 重新歸屬
//
// 2026-09-02 22:10（Asia/Taipei）之前的 hook 以 cwd basename 去非 ASCII 產 id，
// 中文目錄全崩成 `__`／`___`／`_raw`…（memory-ops-cutover.md §4.1）。
// 這批 spool 記錄行的 project_id 不可信；改從 transcript 內第一個 `cwd`
// （Claude：頂層 `cwd`；Codex：`session_meta.payload.cwd`）經 resolveProjectId
// （cwdIsExplicit=true，與 hook 同規則）推導。
// 記錄行 timestamp >= cutoff → 新 hook 寫的，一律信記錄行、不開 transcript。
// transcript 沒 cwd／讀不到／解析失敗 → 維持記錄行 project_id（fail-safe）。
// 已知限制：舊時代 session 中途 cd 到別的 repo 仍歸第一個 cwd 的專案（接受）。
// ---------------------------------------------------------------------------
const BACKLOG_PROJECT_ID_CUTOFF_MS = Date.parse('2026-09-02T22:10:00+08:00');
export const TRANSCRIPT_CWD_SCAN_BYTES = 256 * 1024;

function recordTimestampMs(record: SpoolRecord): number | null {
  if (typeof record.timestamp !== 'string') return null;
  const ms = Date.parse(record.timestamp);
  return Number.isFinite(ms) ? ms : null;
}

function extractCwdFromTranscriptLine(line: string): string | null {
  if (!line.includes('"cwd"')) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const top = (parsed as { cwd?: unknown }).cwd;
  if (typeof top === 'string' && top.trim().length > 0) return top.trim();
  const payload = (parsed as { payload?: unknown }).payload;
  if (payload && typeof payload === 'object') {
    const nested = (payload as { cwd?: unknown }).cwd;
    if (typeof nested === 'string' && nested.trim().length > 0) return nested.trim();
  }
  return null;
}

/**
 * 讀 transcript 開頭最多 maxBytes，回第一個 cwd；任何錯誤都回 null（不拋，拋了會讓整個 tick 失敗）。
 * 只接受 regular file（lstat，不跟隨 symlink：指向 FIFO／裝置的 symlink 會讓 open 阻塞而吃掉 tick 預算）。
 * 多讀 1 byte 判定是否真的截斷：剛好 maxBytes 且無結尾換行的完整行不會被誤丟（Codex R1 finding 3）。
 */
export async function readFirstTranscriptCwd(path: string, maxBytes: number): Promise<string | null> {
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    const info = await lstat(path);
    if (!info.isFile()) return null;
    handle = await open(path, 'r');
    const buffer = Buffer.alloc(maxBytes + 1);
    const { bytesRead } = await handle.read(buffer, 0, maxBytes + 1, 0);
    return firstCwdInPrefix(buffer.subarray(0, bytesRead), maxBytes);
  } catch {
    // 原檔不在（例：Codex 已壓成 .jsonl.zst）→ 解壓後只看開頭同樣的 maxBytes。
    const compressed = await readCompressedTranscript(path);
    return compressed ? firstCwdInPrefix(compressed, maxBytes) : null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/** 只看 buffer 開頭 maxBytes；buffer 比 maxBytes 長代表截斷，最後一段是半行不解析。 */
function firstCwdInPrefix(buffer: Buffer, maxBytes: number): string | null {
  const truncated = buffer.length > maxBytes;
  const text = buffer.subarray(0, Math.min(buffer.length, maxBytes)).toString('utf8');
  const lines = text.split('\n');
  const completeCount = truncated ? lines.length - 1 : lines.length;
  for (let i = 0; i < completeCount; i += 1) {
    const cwd = extractCwdFromTranscriptLine(lines[i]);
    if (cwd) return cwd;
  }
  return null;
}

/**
 * 決定此 snapshot 的 project_id，並視情況持久化到 state.projectId（呼叫端負責寫 state 檔）。
 * 時代證據看**整個 spool 檔**（cursor 之前已消耗的記錄行也算，Codex R1c important 2）：
 * 1. 任一「帶 project_id 且 timestamp >= cutoff」的 event → 新 hook 寫的＝權威來源，直接信它並寫入 state
 *    （可覆寫先前推導值；穩定路由下值相同）。
 * 2. 沒有任何「帶 project_id 且 timestamp 可解析且 < cutoff」的 event（整檔 sentinel-only、timestamp 缺失或異常）
 *    → fail-safe：先用 state 已確認的 id，再退到記錄行 id，最後才是目錄名 best-effort 解碼；解碼結果**不**寫入 state。
 * 3. 有舊時代 event → state 已確認就沿用（同一 spool 檔只推導一次，跨 tick 一致）；否則讀 transcript
 *    第一個 cwd 推導並寫入 state；無 cwd／讀失敗 → 維持記錄行 id、不寫 state（之後 transcript 出現仍可修正）。
 * Stop sentinel 只有 transcript_path／hwm_offset，不能當任何時代的證據（見 memory-ops-cutover §4.1）。
 * 已知殘餘風險（Codex R1c，留使用者裁決 #c7b7974a）：舊 id == 新 id 的檔案若在 Stop 之後、worker 處理之前
 * 改了 CLAUDE.md marker，推導會讀到新 marker（TOCTOU）；根治需 sentinel 攜帶 metadata。
 */
async function resolveSessionProjectId(
  records: SpoolRecord[],
  priorRecords: SpoolRecord[],
  spool: SpoolSession,
  sessionId: string,
  state: CaptureStateV2,
  stdout: { write(chunk: string): unknown },
): Promise<string> {
  const recordProjectId =
    firstString(records, 'project_id') ??
    firstString(priorRecords, 'project_id') ??
    state.projectId ??
    spool.projectIdFromPath;
  let sawOldEra = false;
  for (const record of [...records, ...priorRecords]) {
    if (typeof record.project_id !== 'string' || record.project_id.length === 0) continue;
    const ms = recordTimestampMs(record);
    if (ms === null) continue;
    if (ms >= BACKLOG_PROJECT_ID_CUTOFF_MS) {
      state.projectId = record.project_id;
      return record.project_id;
    }
    sawOldEra = true;
  }
  if (!sawOldEra) return state.projectId ?? recordProjectId;
  if (state.projectId) return state.projectId;
  const transcriptPath = firstString(records, 'transcript_path') ?? firstString(priorRecords, 'transcript_path');
  const cwd = transcriptPath
    ? await readFirstTranscriptCwd(transcriptPath, TRANSCRIPT_CWD_SCAN_BYTES)
    : null;
  if (!cwd) return recordProjectId;
  let resolved = recordProjectId;
  try {
    const derived = resolveProjectId({ cwd, cwdIsExplicit: true });
    if (derived.length > 0) resolved = derived;
  } catch {
    return recordProjectId;
  }
  if (resolved !== recordProjectId) {
    stdout.write(
      `[cc-memory] auto-capture info: project-id-remapped session=${sessionId} old=${recordProjectId} new=${resolved}\n`
    );
  }
  state.projectId = resolved;
  return resolved;
}

// 注入污染防線：transcript 是 JSONL，逐行過濾——整行含 INJECTION_MARKER 即丟棄，
// 避免 SessionStart 注入的 Recent Activity 索引被 LLM 再抽成 observation
// （見 docs/auto-capture-v0.5/plan.md §Injection Pollution Defense）。
// 只影響送 LLM 的文字；HWM/spool offset 語義不變（offset 仍以原始 window 邊界計算，
// 全行被濾成空窗口時走既有空窗口 skip 路徑）。無 marker 時原字串原樣回傳（不擾動位元組邊界）。
function stripInjectionMarkerLines(transcript: string): string {
  if (transcript.length === 0 || !transcript.includes(INJECTION_MARKER)) {
    return transcript;
  }
  return transcript
    .split('\n')
    .filter((line) => !line.includes(INJECTION_MARKER))
    .join('\n');
}

async function readTranscriptBuffer(
  path: string,
  boundary: number,
  snapshotDir?: string,
): Promise<Buffer | null> {
  // 原檔不在就退到 <path>.zst（Codex 壓縮）；兩者皆無才看 archive snapshot。
  const original = await readTranscriptSource(path);
  if (original && original.length >= boundary) return original;
  const root = snapshotDir?.trim();
  if (!root) return original;
  try {
    const snapshot = await readFile(join(resolve(root), `${sha256(path)}.jsonl`));
    return snapshot.length >= boundary ? snapshot : original;
  } catch {
    return original;
  }
}

function splitTranscriptChunk(chunk: TranscriptChunk): TranscriptChunk[] | null {
  if (chunk.raw.length <= PROMPT_TOO_LONG_RETRY_MIN_BYTES) return null;
  const maxBytes = Math.max(PROMPT_TOO_LONG_RETRY_MIN_BYTES, Math.floor(chunk.raw.length / 2));
  const chunks = splitTranscriptRange(
    chunk.path,
    chunk.pathHash,
    chunk.raw,
    0,
    chunk.raw.length,
    maxBytes
  ).map((part) => ({
    ...part,
    start: chunk.start + part.start,
    end: chunk.start + part.end,
  }));
  return chunks.length > 1 ? chunks : null;
}

function prioritizePersistedSplitBoundary(
  chunk: TranscriptChunk,
  splitHints: Record<string, CaptureSplitHint>,
  sourceBuffer: Buffer
): TranscriptChunk[] | null {
  const candidates = Object.values(splitHints)
    .filter(
      (hint) =>
        hint.pathHash === chunk.pathHash &&
        hint.start >= 0 &&
        hint.start <= chunk.start &&
        hint.end > chunk.start &&
        hint.end < chunk.end
    )
    .sort((left, right) => left.end - right.end);

  for (const hint of candidates) {
    const relativeEnd = hint.end - chunk.start;
    const hintedRaw = chunk.raw.subarray(0, relativeEnd);
    if (
      hint.end > sourceBuffer.length ||
      sha256(sourceBuffer.subarray(hint.start, hint.end)) !== hint.contentHash
    ) {
      continue;
    }
    return [
      {
        ...chunk,
        end: hint.end,
        raw: hintedRaw,
      },
      {
        ...chunk,
        start: hint.end,
        raw: chunk.raw.subarray(relativeEnd),
      },
    ];
  }
  return null;
}

interface ReadSpoolResult {
  records: SpoolRecord[];
  malformedCount: number;
  lineOffsets: Array<{ start: number; end: number }>;
  safeEnd: number;
}

function readSpoolBuffer(buffer: Buffer, start: number, end: number): ReadSpoolResult | null {
  const safeStart = Math.max(0, Math.min(start, buffer.length));
  let safeEnd = Math.max(safeStart, Math.min(end, buffer.length));
  if (safeStart >= safeEnd) return null;

  const lastNewline = buffer.lastIndexOf(0x0a, safeEnd - 1);
  if (lastNewline < safeStart) {
    return null;
  }
  safeEnd = lastNewline + 1;
  if (safeStart >= safeEnd) return null;

  const slice = buffer.subarray(safeStart, safeEnd);
  const { records, malformedCount, lineOffsets } = parseSpoolRecords(slice);
  return { records, malformedCount, lineOffsets, safeEnd };
}


function captureTextForTokenEstimate(extraction: CaptureLlmExtraction): string {
  return [
    extraction.session_summary.summary,
    extraction.session_summary.keywords.join(' '),
    extraction.session_summary.decisions.join(' '),
    extraction.session_summary.next_steps.join(' '),
    ...extraction.observations.flatMap((observation) => [
      observation.title,
      observation.subtitle ?? '',
      observation.facts.join(' '),
      observation.concepts.join(' '),
      observation.files.join(' '),
      observation.narrative,
    ]),
  ].join('\n');
}

/**
 * rollup 的 metadata 欄位讀回來不一定是物件：postgres-js 的 jsonb 解析在某些 client 設定下會關掉
 * （CI 測試庫的 `db.execute` 實測回字串，2026-11-08），字串就自己 JSON.parse 一次；壞字串當沒有。
 */
export function metadataRecord(metadata: unknown): Record<string, unknown> | null {
  let value = metadata;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function existingCaptureMetadata(metadata: unknown): CaptureMetadata | null {
  const root = metadataRecord(metadata);
  if (!root) return null;
  const capture = root.capture;
  if (!capture || typeof capture !== 'object' || Array.isArray(capture)) return null;
  const record = capture as Partial<CaptureMetadata>;
  return {
    version: '0.5',
    session_id: typeof record.session_id === 'string' ? record.session_id : '',
    observation_ids: Array.isArray(record.observation_ids)
      ? record.observation_ids.filter((id): id is string => typeof id === 'string')
      : [],
    model: typeof record.model === 'string' ? record.model : '',
    spool_offsets: Array.isArray(record.spool_offsets)
      ? record.spool_offsets.filter(
          (offset): offset is { start: number; end: number } =>
            Boolean(offset) &&
            typeof offset === 'object' &&
            typeof (offset as { start?: unknown }).start === 'number' &&
            typeof (offset as { end?: unknown }).end === 'number'
        )
      : [],
    transcript_sources: Array.isArray(record.transcript_sources)
      ? record.transcript_sources.filter(
          (source): source is TranscriptSourceRange =>
            Boolean(source) &&
            typeof source === 'object' &&
            typeof (source as { path_hash?: unknown }).path_hash === 'string' &&
            typeof (source as { start?: unknown }).start === 'number' &&
            typeof (source as { end?: unknown }).end === 'number'
        )
      : [],
    summarize_count:
      typeof record.summarize_count === 'number' && Number.isFinite(record.summarize_count)
        ? record.summarize_count
        : 0,
    discovery_tokens:
      typeof record.discovery_tokens === 'number' && Number.isFinite(record.discovery_tokens)
        ? record.discovery_tokens
        : 0,
    empty_observation_windows: Array.isArray(record.empty_observation_windows)
      ? record.empty_observation_windows.filter(
          (entry): entry is CaptureMetadata['empty_observation_windows'][number] =>
            Boolean(entry) &&
            typeof entry === 'object' &&
            typeof (entry as { start?: unknown }).start === 'number' &&
            typeof (entry as { end?: unknown }).end === 'number' &&
            (entry as { reason?: unknown }).reason === 'no_high_value_observations'
        )
      : [],
    ...(typeof record.summary_guard_kept === 'number' && Number.isFinite(record.summary_guard_kept)
      ? { summary_guard_kept: record.summary_guard_kept }
      : {}),
    ...parseSummaryGuardPending(record.summary_guard_pending),
    ...(parseSourceTimestampMs(record.occurred_at) !== null ? { occurred_at: record.occurred_at } : {}),
  };
}

/** Parse summary_guard_pending from metadata: supports old string form and new object form. */
function parseSummaryGuardPending(
  value: unknown,
): { summary_guard_pending: SummaryGuardPending } | Record<string, never> {
  if (typeof value === 'string' && value.length > 0) {
    // Backward compat: old string form → wrap as object with empty arrays.
    return { summary_guard_pending: { summary: value, decisions: [], next_steps: [] } };
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    if (typeof obj.summary === 'string' && obj.summary.length > 0) {
      return {
        summary_guard_pending: {
          summary: obj.summary,
          decisions: Array.isArray(obj.decisions)
            ? obj.decisions.filter((d): d is string => typeof d === 'string')
            : [],
          next_steps: Array.isArray(obj.next_steps)
            ? obj.next_steps.filter((d): d is string => typeof d === 'string')
            : [],
        },
      };
    }
  }
  return {};
}

function normalizeTranscriptSources(sources: TranscriptSourceRange[]): TranscriptSourceRange[] {
  const sorted = [...sources]
    .filter((source) => source.end > source.start)
    .sort((a, b) =>
      a.path_hash.localeCompare(b.path_hash) || a.start - b.start || a.end - b.end
    );
  const merged: TranscriptSourceRange[] = [];
  for (const source of sorted) {
    const previous = merged[merged.length - 1];
    if (
      previous &&
      previous.path_hash === source.path_hash &&
      source.start <= previous.end
    ) {
      previous.end = Math.max(previous.end, source.end);
    } else {
      merged.push({ ...source });
    }
  }
  return merged;
}

function transcriptSourceCovered(
  sources: TranscriptSourceRange[],
  candidate: TranscriptSourceRange
): boolean {
  return normalizeTranscriptSources(sources).some(
    (source) =>
      source.path_hash === candidate.path_hash &&
      source.start <= candidate.start &&
      source.end >= candidate.end
  );
}

function mergeMetadata(metadata: unknown, capture: CaptureMetadata): Record<string, unknown> {
  const base: Record<string, unknown> = { ...(metadataRecord(metadata) ?? {}) };
  base.capture = capture;
  return base;
}

async function safeEmbedding(
  generateEmbedding: (text: string) => Promise<number[] | null>,
  text: string,
  embeddingExpected: boolean,
): Promise<{
  value: number[] | null;
  failed: boolean;
  policy?: EmbeddingPolicyEvidence;
}> {
  const prepared = prepareEmbeddingText(text);
  try {
    const value = await generateEmbedding(prepared.text);
    return {
      value,
      failed: embeddingExpected && value === null,
      policy: value === null ? undefined : prepared.evidence,
    };
  } catch {
    return { value: null, failed: embeddingExpected };
  }
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

export type PriorSummaryLookup =
  /**
   * transcriptSources＝既有 rollup 已涵蓋的對話檔範圍（path_hash＋位移）。死信回填缺口時拿它判斷時序：
   * 同一對話檔內位移單調，跨 spool 輪替（spool 檔改名封存後位移歸零）也不受影響；spool_offsets 不能當時間軸。
   */
  | { kind: 'active'; summary: CapturePriorSummary; transcriptSources: TranscriptSourceRange[] }
  /** 同鍵只剩 Step C 併掉的 archived 列：這條 spool 的目的地已搬走，不得在舊專案重建 rollup。 */
  | { kind: 'merged'; mergedInto: string }
  | { kind: 'none' }
  /** 查詢本身失敗（DB 斷線等）：live worker 視同 none 照舊抽取；replay 必須 fail-closed，不能猜。 */
  | { kind: 'error'; message: string };

/**
 * 接力摘要（2026-09-12）：抽取前撈同 session 既有 canonical rollup 的 summary／decisions／next_steps
 * 餵給 LLM（見 capture-llm.ts CapturePriorSummary）。
 * - active 命中 → 帶摘要；
 * - 沒有 active 但有 archived＋merged_into（Step C 2026-09-05 合併殘留）→ 回 'merged'，呼叫端
 *   fail-closed：不叫 LLM、不推進 checkpoint（Codex R3 #1 止血；完整路由屬 Step C 後續項）；
 * - 其餘（含 DB 出錯）→ 'none'，退回舊行為（摘要只反映本段），不擋抽取。
 */
export async function loadPriorSessionSummary(
  db: DbClient,
  projectId: string,
  sessionId: string
): Promise<PriorSummaryLookup> {
  const idempotencyKey = `capture:v05:${projectId}:${sessionId}`;
  try {
    const rows = await executeRows<{
      status: unknown; merged_into: unknown; summary: unknown; decisions: unknown; next_steps: unknown; metadata: unknown;
    }>(
      db,
      sql`
        SELECT status, merged_into, summary, decisions, next_steps, metadata
        FROM project_memories
        WHERE project_id = ${projectId}
          AND idempotency_key = ${idempotencyKey}
          AND (status = 'active' OR (status = 'archived' AND merged_into IS NOT NULL))
        ORDER BY (status = 'active') DESC
        LIMIT 1
      `
    );
    const row = rows[0];
    if (!row) return { kind: 'none' };
    if (row.status !== 'active') {
      return { kind: 'merged', mergedInto: typeof row.merged_into === 'string' ? row.merged_into : 'unknown' };
    }
    if (typeof row.summary !== 'string' || row.summary.length === 0) return { kind: 'none' };
    // Check for a pending summary from a guarded window that needs merging.
    const capture = existingCaptureMetadata(row.metadata);
    const pendingSummary = capture?.summary_guard_pending;
    return {
      kind: 'active',
      summary: {
        summary: row.summary,
        decisions: stringArray(row.decisions),
        next_steps: stringArray(row.next_steps),
        ...(pendingSummary ? { pendingSummary } : {}),
      },
      transcriptSources: capture?.transcript_sources ?? [],
    };
  } catch (error) {
    return { kind: 'error', message: error instanceof Error ? error.message : String(error) };
  }
}

/** 同鍵只剩 archived＋merged_into 的列（Step C 合併殘留）→ 回 merged_into；否則 null。 */
async function selectMergedRollup(tx: DbClient, projectId: string, idempotencyKey: string): Promise<string | null> {
  const rows = await executeRows<{ merged_into: unknown }>(
    tx,
    sql`
      SELECT merged_into
      FROM project_memories
      WHERE project_id = ${projectId}
        AND idempotency_key = ${idempotencyKey}
        AND status = 'archived'
        AND merged_into IS NOT NULL
      LIMIT 1
    `
  );
  if (!rows[0]) return null;
  return typeof rows[0].merged_into === 'string' ? rows[0].merged_into : 'unknown';
}

async function selectRollup(tx: DbClient, projectId: string, idempotencyKey: string): Promise<RollupRow | null> {
  const rows = await executeRows<RollupRow>(
    tx,
    sql`
      SELECT id, metadata
      FROM project_memories
      WHERE project_id = ${projectId}
        AND idempotency_key = ${idempotencyKey}
        AND status = 'active'
      LIMIT 1
    `
  );
  return rows[0] ?? null;
}

/**
 * 這場既有 active 觀察的最大 observed_at（毫秒），給 observed_at 的保序下限用。
 * 必須在拿到同場寫入鎖之後呼叫。走 observations_session_idx (project_id, session_id, observed_at) 由後往前掃。
 */
async function selectSessionMaxObservedMs(tx: DbClient, projectId: string, sessionId: string): Promise<number | null> {
  // epoch 毫秒（可能帶微秒小數）取 floor：floor + 1ms 仍嚴格晚於原值。
  const rows = await executeRows<{ ms: number | string | null }>(
    tx,
    sql`
      SELECT (extract(epoch FROM observed_at) * 1000)::float8 AS ms
      FROM observations
      WHERE project_id = ${projectId}
        AND session_id = ${sessionId}
        AND status = 'active'
      ORDER BY observed_at DESC
      LIMIT 1
    `
  );
  const value = rows[0]?.ms;
  if (value === null || value === undefined) return null;
  const ms = Math.floor(Number(value));
  return Number.isFinite(ms) ? ms : null;
}

async function insertRollup(
  tx: DbClient,
  input: {
    window: CaptureWindow;
    extraction: CaptureLlmExtraction;
    model: string;
    idempotencyKey: string;
    contentHash: string;
    writerHost: string;
    embedding: number[] | null;
    metadata: Record<string, unknown>;
  }
): Promise<string> {
  const summary = input.extraction.session_summary;
  const rows = await executeRows<{ id: string }>(
    tx,
    sql`
      INSERT INTO project_memories (
        project_id,
        type,
        summary,
        keywords,
        decisions,
        next_steps,
        ${embeddingColumnSql()},
        status,
        idempotency_key,
        content_hash,
        writer_host,
        metadata
      )
      VALUES (
        ${input.window.projectId},
        'session',
        ${summary.summary},
        ${pgTextArrayLiteral(summary.keywords)}::text[],
        ${pgTextArrayLiteral(summary.decisions)}::text[],
        ${pgTextArrayLiteral(summary.next_steps)}::text[],
        ${vectorLiteral(input.embedding)}::vector,
        'active',
        ${input.idempotencyKey},
        ${input.contentHash},
        ${input.writerHost},
        ${JSON.stringify(input.metadata)}::jsonb
      )
      RETURNING id
    `
  );
  return rows[0].id;
}

async function updateRollup(
  tx: DbClient,
  input: {
    rollupId: string;
    window: CaptureWindow;
    extraction: CaptureLlmExtraction;
    contentHash: string;
    writerHost: string;
    embedding: number[] | null;
    metadata: Record<string, unknown>;
  }
): Promise<void> {
  const summary = input.extraction.session_summary;
  await tx.execute(sql`
    UPDATE project_memories
    SET
      summary = ${summary.summary},
      keywords = ${pgTextArrayLiteral(summary.keywords)}::text[],
      decisions = ${pgTextArrayLiteral(summary.decisions)}::text[],
      next_steps = ${pgTextArrayLiteral(summary.next_steps)}::text[],
      ${embeddingColumnSql()} = ${vectorLiteral(input.embedding)}::vector,
      ${inactiveEmbeddingColumnSql()} = NULL,
      content_hash = ${input.contentHash},
      writer_host = ${input.writerHost},
      metadata = ${JSON.stringify(input.metadata)}::jsonb,
      updated_at = NOW()
    WHERE id = ${input.rollupId}
  `);
}

/**
 * Update only the metadata (and updated_at) of an existing rollup, without touching
 * summary, keywords, decisions, next_steps, or embedding.  Used when the summary
 * degradation guard fires: observations are still persisted, metadata (including the
 * guard counter) is written, but the accumulated summary is kept intact.
 */
async function updateRollupMetadataOnly(
  tx: DbClient,
  input: {
    rollupId: string;
    metadata: Record<string, unknown>;
  }
): Promise<void> {
  await tx.execute(sql`
    UPDATE project_memories
    SET
      metadata = ${JSON.stringify(input.metadata)}::jsonb,
      updated_at = NOW()
    WHERE id = ${input.rollupId}
  `);
}

// drizzle raw sql template 對 JS array 參數會綁成 record（PG 報 cannot cast type
// record to text[]）——以 PG array literal 文字綁定再 ::text[] cast。
function pgTextArrayLiteral(values: string[]): string {
  const quoted = values.map(
    (value) => `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
  );
  return `{${quoted.join(',')}}`;
}

function observationHash(window: CaptureWindow, observation: CaptureLlmObservation): string {
  return contentHash([
    window.projectId,
    window.sessionId,
    observation.type,
    observation.title,
    observation.subtitle ?? null,
    observation.facts,
    observation.concepts,
    observation.files,
    observation.narrative,
  ]);
}

async function insertObservation(
  tx: DbClient,
  input: {
    window: CaptureWindow;
    observation: CaptureLlmObservation;
    rollupId: string;
    model: string;
    writerHost: string;
    observedAt: Date;
    embedding: number[] | null;
    embeddingPolicy?: EmbeddingPolicyEvidence;
    source: TranscriptSourceRange;
  }
): Promise<string | null> {
  const hash = observationHash(input.window, input.observation);
  // spec 欄位契約：discovery_tokens 由 worker 寫入時計算（estimator ≥13，滿足 CHECK > 0），
  // 不採信 LLM 輸出
  const discoveryTokens = estimateDiscoveryTokens(
    [
      input.observation.title,
      input.observation.subtitle ?? '',
      ...input.observation.facts,
      ...input.observation.concepts,
      ...input.observation.files,
      input.observation.narrative,
    ].join('\n')
  );
  const captureMetadata = {
    capture: {
      version: '0.5',
      model: input.model,
      spool_offset: {
        start: input.window.spoolOffsetStart,
        end: input.window.spoolOffsetEnd,
      },
      hwm_offset: {
        start: input.window.hwmOffsetStart,
        end: input.window.hwmOffsetEnd,
      },
      transcript_source: input.source,
    },
  };
  const metadata = input.embeddingPolicy
    ? mergeEmbeddingPolicyMetadata(captureMetadata, input.embeddingPolicy)
    : captureMetadata;
  const rows = await executeRows<{ id: string }>(
    tx,
    sql`
      INSERT INTO observations (
        project_id,
        session_id,
        rollup_memory_id,
        type,
        title,
        subtitle,
        facts,
        concepts,
        files,
        narrative,
        ${embeddingColumnSql()},
        discovery_tokens,
        source_hook,
        content_hash,
        writer_host,
        metadata,
        observed_at
      )
      VALUES (
        ${input.window.projectId},
        ${input.window.sessionId},
        ${input.rollupId},
        ${input.observation.type},
        ${input.observation.title},
        ${input.observation.subtitle ?? null},
        ${pgTextArrayLiteral(input.observation.facts)}::text[],
        ${pgTextArrayLiteral(input.observation.concepts)}::text[],
        ${pgTextArrayLiteral(input.observation.files)}::text[],
        ${input.observation.narrative},
        ${vectorLiteral(input.embedding)}::vector,
        ${discoveryTokens},
        'post-tool-use',
        ${hash},
        ${input.writerHost},
        ${JSON.stringify(metadata)}::jsonb,
        ${input.observedAt.toISOString()}::timestamptz
      )
      ON CONFLICT (project_id, session_id, content_hash) WHERE status = 'active'
      DO NOTHING
      RETURNING id
    `
  );
  return rows[0]?.id ?? null;
}

/** Preserve finalization generation and retry fencing across new extraction windows. */
function finalizationMetadata(metadata: unknown): Record<string, unknown> {
  const capture = (metadataRecord(metadata) as { capture?: Record<string, unknown> } | null)?.capture ?? {};
  return Object.fromEntries(Object.entries(capture).filter(([key]) => key.startsWith('finaliz')));
}

async function writeCaptureWindow(
  tx: DbClient,
  window: CaptureWindow,
  extraction: CaptureLlmExtraction,
  rawResponse: CaptureLlmRawResponse,
  source: TranscriptSourceRange,
  options: Required<Pick<CaptureWorkerOptions, 'writerHost' | 'generateEmbedding'>> & {
    embeddingExpected: boolean;
    summaryGuardEnabled?: boolean;
    priorSummaryText?: string | null;
    stdout?: { write(chunk: string): unknown };
  }
): Promise<WriteWindowResult> {
  const summary = extraction.session_summary;
  const idempotencyKey = `capture:v05:${window.projectId}:${window.sessionId}`;
  // 同一場對話一次只讓一個交易寫（交易結束自動放鎖）：背景服務與補舊帳若同時寫同一場，
  // 兩邊會讀到同一個「既有最大 observed_at」而配出相同時間，後提交的也會用舊快照蓋掉 rollup metadata
  // （含 occurred_at）。鎖要在讀 rollup 與時間下限之前拿。
  await executeRows(tx, sql`SELECT pg_advisory_xact_lock(hashtextextended(${idempotencyKey}, 0))`);
  const existing = await selectRollup(tx, window.projectId, idempotencyKey);
  if (!existing) {
    // 交易內再擋一次：抽取前的 prior lookup 若剛好失敗（回 none），這裡是最後一道，
    // 不然會在舊專案插回一筆 active rollup（partial unique index 只管 active 列）。
    const mergedInto = await selectMergedRollup(tx, window.projectId, idempotencyKey);
    if (mergedInto) {
      throw new Error(`rollup for ${idempotencyKey} was merged into ${mergedInto}; refusing to recreate it`);
    }
  }
  const previousCapture = existingCaptureMetadata(existing?.metadata);
  if (transcriptSourceCovered(previousCapture?.transcript_sources ?? [], source)) {
    return { observationsWritten: 0, rollupsWritten: 0, embeddingFailed: 0, replayed: true };
  }

  // Summary degradation guard — check BEFORE computing rollup embedding so a
  // guarded window does not waste a Gemini call.  Uses PRIOR_SUMMARY_MAX_SUMMARY_CHARS
  // as an upper clamp so an oversized prior (> schema limit) can still be replaced by
  // a spec-compliant new summary.
  const guardTriggered =
    options.summaryGuardEnabled !== false &&
    existing !== null &&
    isSummaryDegraded(options.priorSummaryText, summary.summary, PRIOR_SUMMARY_MAX_SUMMARY_CHARS);

  const rollupContentHash = contentHash([
    window.projectId,
    'session',
    summary.summary,
    summary.keywords,
    summary.decisions,
    summary.next_steps,
  ]);
  const discoveryTokens = estimateDiscoveryTokens(captureTextForTokenEstimate(extraction));

  // Skip rollup embedding when guard will keep the prior summary — the old
  // embedding stays and we avoid a stale embedding_policy.input_sha256.
  const rollupEmbedding = guardTriggered
    ? { value: null, failed: false, policy: undefined }
    : await safeEmbedding(
        options.generateEmbedding,
        composeEmbeddingText(summary.summary, summary.keywords, summary.decisions),
        options.embeddingExpected,
      );
  let embeddingFailed = rollupEmbedding.failed ? 1 : 0;

  // at-least-once 重放守衛：transaction commit 後 HWM 寫入若失敗，同 window 會重跑；
  // 已見過的 spool offset 區間不重複 append、summarize_count 不重複遞增。
  const previousOffsets = previousCapture?.spool_offsets ?? [];
  const isReplayedWindow = previousOffsets.some(
    (offset) => offset.start === window.spoolOffsetStart && offset.end === window.spoolOffsetEnd
  );

  // Carry forward the existing guard counter so it accumulates across windows.
  const priorGuardKept = previousCapture?.summary_guard_kept ?? 0;

  // observed_at 用對話內容時間（補舊帳不再寫成抽取當天）；floor／cap 規則見 source-time.ts。
  const processingMs = window.processingTime.getTime();
  const timePlan = planWindowObservedAt({
    ...resolveWindowSourceTimes({ transcript: window.transcript, records: window.records, processingMs }),
    previousOccurredMs: parseSourceTimestampMs(previousCapture?.occurred_at),
    sessionMaxObservedMs: await selectSessionMaxObservedMs(tx, window.projectId, window.sessionId),
    processingMs,
    offset: window.observedAtOffset ?? 0,
    count: extraction.observations.length,
  });

  const baseCapture: CaptureMetadata = {
    ...finalizationMetadata(existing?.metadata),
    version: '0.5',
    session_id: window.sessionId,
    observation_ids: previousCapture?.observation_ids ?? [],
    model: rawResponse.model,
    spool_offsets: isReplayedWindow
      ? previousOffsets
      : [...previousOffsets, { start: window.spoolOffsetStart, end: window.spoolOffsetEnd }],
    transcript_sources: normalizeTranscriptSources([
      ...(previousCapture?.transcript_sources ?? []),
      source,
    ]),
    summarize_count: (previousCapture?.summarize_count ?? 0) + 1,
    // When guard fires the stored summary is unchanged, so keep the prior discovery_tokens
    // that match it; otherwise use the freshly estimated value for the new summary.
    discovery_tokens: guardTriggered
      ? (previousCapture?.discovery_tokens ?? discoveryTokens)
      : discoveryTokens,
    empty_observation_windows:
      extraction.observations.length === 0 && !isReplayedWindow
        ? [
            ...(previousCapture?.empty_observation_windows ?? []),
            {
              start: window.spoolOffsetStart,
              end: window.spoolOffsetEnd,
              reason: 'no_high_value_observations',
            },
          ]
        : previousCapture?.empty_observation_windows ?? [],
    // Always carry forward the guard counter; increment only when guard fires.
    ...(guardTriggered
      ? { summary_guard_kept: priorGuardKept + 1 }
      : priorGuardKept > 0
        ? { summary_guard_kept: priorGuardKept }
        : {}),
    // When the guard triggers, merge the rejected session_summary into any existing
    // pending (consecutive guard hits must not drop the earlier window — the guard
    // firing means the LLM ignored cumulative context, so the newer output cannot be
    // assumed to subsume the older one).  On a normal (non-guarded) write, the field
    // is omitted (= cleared from metadata).
    ...(guardTriggered
      ? {
          summary_guard_pending: mergeGuardPending(
            previousCapture?.summary_guard_pending,
            {
              summary: summary.summary,
              decisions: summary.decisions,
              next_steps: summary.next_steps,
            },
            {
              maxSummaryChars: PRIOR_SUMMARY_MAX_SUMMARY_CHARS,
              maxItems: PRIOR_SUMMARY_MAX_ITEMS,
              maxItemChars: PRIOR_SUMMARY_MAX_ITEM_CHARS,
            },
          ),
        }
      : {}),
    ...(timePlan.occurredAtMs !== null ? { occurred_at: new Date(timePlan.occurredAtMs).toISOString() } : {}),
  };

  let rollupId = existing?.id ?? null;
  if (!rollupId) {
    const captureMetadata = mergeMetadata(existing?.metadata, baseCapture);
    const initialMetadata = rollupEmbedding.policy
      ? mergeEmbeddingPolicyMetadata(captureMetadata, rollupEmbedding.policy)
      : captureMetadata;
    rollupId = await insertRollup(tx, {
      window,
      extraction,
      model: rawResponse.model,
      idempotencyKey,
      contentHash: rollupContentHash,
      writerHost: options.writerHost,
      embedding: rollupEmbedding.value,
      metadata: initialMetadata,
    });
  }

  const insertedObservationIds: string[] = [];
  for (let index = 0; index < extraction.observations.length; index += 1) {
    const observation = extraction.observations[index];
    const observedAt = new Date(timePlan.observedAtMs[index]);
    const observationEmbedding = await safeEmbedding(
      options.generateEmbedding,
      composeObservationEmbeddingText(observation),
      options.embeddingExpected,
    );
    if (observationEmbedding.failed) embeddingFailed += 1;
    const insertedId = await insertObservation(tx, {
      window,
      observation,
      rollupId,
      model: rawResponse.model,
      writerHost: options.writerHost,
      observedAt,
      embedding: observationEmbedding.value,
      embeddingPolicy: observationEmbedding.policy,
      source,
    });
    if (insertedId) insertedObservationIds.push(insertedId);
  }

  const finalCapture: CaptureMetadata = {
    ...baseCapture,
    observation_ids: [...baseCapture.observation_ids, ...insertedObservationIds],
  };
  const captureMetadata = mergeMetadata(existing?.metadata, finalCapture);
  // When the guard fires we keep the existing embedding and its policy untouched —
  // applying mergeEmbeddingPolicyMetadata here would record input_sha256 for a
  // summary that was never actually stored.
  const finalMetadata = (!guardTriggered && rollupEmbedding.policy)
    ? mergeEmbeddingPolicyMetadata(captureMetadata, rollupEmbedding.policy)
    : captureMetadata;

  if (guardTriggered) {
    options.stdout?.write(
      `[cc-memory] auto-capture info: summary-guard-kept session=${window.sessionId} project=${window.projectId} prior_len=${options.priorSummaryText?.length ?? 0} new_len=${summary.summary.length}\n`
    );
    await updateRollupMetadataOnly(tx, {
      rollupId,
      metadata: finalMetadata,
    });
  } else {
    await updateRollup(tx, {
      rollupId,
      window,
      extraction,
      contentHash: rollupContentHash,
      writerHost: options.writerHost,
      embedding: rollupEmbedding.value,
      metadata: finalMetadata,
    });
  }

  return {
    observationsWritten: insertedObservationIds.length,
    rollupsWritten: 1,
    embeddingFailed,
  };
}

function llmErrorCode(error: unknown): string {
  if (error instanceof CaptureSourceUnavailableError) return error.code;
  if (error instanceof CaptureLlmValidationError) return error.code;
  return 'LLM_EXTRACT_FAILED';
}

function llmErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function llmRawOutputFromError(error: unknown): string | undefined {
  if (
    error instanceof CaptureLlmValidationError &&
    typeof error.details.rawOutput === 'string'
  ) {
    return error.details.rawOutput;
  }
  if (error && typeof error === 'object' && typeof (error as { text?: unknown }).text === 'string') {
    return (error as { text: string }).text;
  }
  return undefined;
}

function truncateLlmRawOutput(rawOutput: string | null | undefined): string | null {
  if (typeof rawOutput !== 'string' || rawOutput.length === 0) return null;
  return rawOutput.slice(0, RAW_LLM_OUTPUT_LIMIT);
}

async function writeDeadLetter(
  root: string,
  window: CaptureWindow,
  input: {
    model: string;
    error: unknown;
    legacyRawText?: string;
    llmRawOutput?: string | null;
    pathHash?: string;
    sourceContentHash?: string;
  }
): Promise<boolean> {
  const llmRawOutput = truncateLlmRawOutput(input.llmRawOutput);
  const hash = contentHash([
    window.projectId,
    window.sessionId,
    window.spoolOffsetStart,
    window.spoolOffsetEnd,
    input.pathHash ?? null,
    input.sourceContentHash ?? null,
    llmErrorCode(input.error),
    input.model,
    llmRawOutput ?? input.legacyRawText ?? llmErrorMessage(input.error),
  ]);
  const deadRoot = join(root, '.dead');
  await mkdir(deadRoot, { recursive: true, mode: 0o700 });
  await chmod(deadRoot, 0o700);
  const payload = {
    metadata: {
      project_id: window.projectId,
      session_id: window.sessionId,
      offset: {
        start: window.spoolOffsetStart,
        end: window.spoolOffsetEnd,
      },
      hwm_offset: {
        start: window.hwmOffsetStart,
        end: window.hwmOffsetEnd,
      },
      source: input.pathHash
        ? {
            path_hash: input.pathHash,
            start: window.hwmOffsetStart,
            end: window.hwmOffsetEnd,
            content_hash: input.sourceContentHash ?? null,
          }
        : undefined,
      error_code: llmErrorCode(input.error),
      model: input.model,
      content_hash: hash,
    },
    error: {
      message: llmErrorMessage(input.error),
    },
    llm_output: input.legacyRawText,
    llm_raw_output: llmRawOutput,
  };
  const path = join(deadRoot, `${hash}.json`);
  try {
    await writeFile(path, JSON.stringify(payload, null, 2), { mode: 0o600, flag: 'wx' });
    await chmod(path, 0o600);
    return true;
  } catch (error) {
    if (error && typeof error === 'object' && (error as { code?: string }).code === 'EEXIST') {
      return false;
    }
    throw error;
  }
}

async function maybeRotateCaptureSpool(
  spool: SpoolSession,
  state: CaptureStateV2,
  hasStopSentinel: boolean,
  nowMs: number
): Promise<boolean> {
  const info = await stat(spool.path).catch(() => null);
  if (!info || state.spool.cursor < info.size) return false;
  if (await stat(finalizeMarkerPath(spool.path)).catch(() => null)) return false;
  const shouldRotateBySize = hasStopSentinel && info.size > ROTATE_SIZE_BYTES;
  const shouldRotateByAge = hasStopSentinel && nowMs - info.mtimeMs > ROTATE_IDLE_MS;
  if (!shouldRotateBySize && !shouldRotateByAge) return false;

  const suffix = `${nowMs}.${state.spool.generation}.sealed`;
  const statePath = statePathFor(spool.path);
  const sealedState = `${statePath}.${suffix}`;
  const sealedSpool = `${spool.path}.${suffix}`;
  await rename(statePath, sealedState);
  try {
    await archiveLegacyFile(hwmPathFor(spool.path), `rotation-${nowMs}`);
    await archiveLegacyFile(retryPathFor(spool.path), `rotation-${nowMs}`);
    await rename(spool.path, sealedSpool);
  } catch (error) {
    await rename(sealedState, statePath).catch(() => undefined);
    throw error;
  }
  return true;
}

function retryPathFor(spoolPath: string): string {
  return spoolPath.replace(/\.jsonl$/, '.retry.json');
}

function tickBudgetMs(env: Record<string, string | undefined>): number {
  const raw = env.CC_CAPTURE_TICK_BUDGET_MS?.trim();
  if (raw === '0') return 0;
  if (!raw) return DEFAULT_TICK_BUDGET_MS;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_TICK_BUDGET_MS;
}

function cursorPathFor(root: string): string {
  return join(root, '.tick-cursor.json');
}

async function loadTickCursor(root: string): Promise<string | null> {
  try {
    const raw = await readFile(cursorPathFor(root), 'utf8');
    const data = JSON.parse(raw) as { lastSessionPath?: string };
    return typeof data.lastSessionPath === 'string' ? data.lastSessionPath : null;
  } catch {
    return null;
  }
}

async function saveTickCursor(root: string, sessionPath: string): Promise<void> {
  const cPath = cursorPathFor(root);
  const tmp = `${cPath}.tmp`;
  await writeFile(tmp, JSON.stringify({ lastSessionPath: sessionPath }), { mode: 0o600 });
  await rename(tmp, cPath).catch(() => undefined);
}

/**
 * 從 cursor 的下一個 session 開始輪流。sessions 必須已依 path localeCompare 排序。
 * cursor 路徑不在清單時（剛處理完的 session 被 seal／rotate 改名、或已進 .dead）
 * 不可從頭重來——否則清單前段永遠佔住每 tick 唯一的處理名額，後段 session 餓死
 * （2026-09-04 事故：8 月起 CC-memory 等排在後段的專案零 rollup）。改從「第一個排在
 * cursor 之後的路徑」接續。
 */
export function rotateSessionsAfterCursor(sessions: SpoolSession[], cursorPath: string | null): SpoolSession[] {
  if (!cursorPath || sessions.length <= 1) return sessions;
  let idx = sessions.findIndex((s) => s.path === cursorPath);
  if (idx < 0) {
    const next = sessions.findIndex((s) => s.path.localeCompare(cursorPath) > 0);
    if (next <= 0) return sessions; // cursor 在最後一個之後或最前面 → 從頭
    idx = next - 1;
  }
  if (idx >= sessions.length - 1) return sessions;
  return [...sessions.slice(idx + 1), ...sessions.slice(0, idx + 1)];
}

/**
 * 每 tick 的處理順序（2026-09-04 使用者拍板「新的先做」）：
 *   1. fresh：spool 檔 mtime 在 freshWindowMs 內的 session，新到舊——今天在用的 session
 *      幾分鐘到一小時內就進記憶，不必等 12k 筆舊 backlog 輪完；
 *   2. stale：其餘依 path 輪流（round-robin cursor 只在這一層推進）。
 * freshWindowMs=0 → 全部視為 stale（舊行為）。
 *
 * 刻意的取捨（reviewer 2026-09-04 提出、使用者拍板時已接受）：fresh 層永遠先走，正式 unit
 * cap=1 時只要有任一 fresh session 有待處理內容，stale 層該 tick 就輪不到——7 月舊 backlog
 * 可能永遠消不完，其去留另議（封存／重歸屬）。若日後要保底，在此加「每 N tick 先跑 stale」。
 */
export function orderSessionsForTick(
  sessions: SpoolSession[],
  cursorPath: string | null,
  nowMs: number,
  freshWindowMs: number,
  quietPeriodMs = 0,
  closedPaths: ReadonlySet<string> = new Set(),
): { ordered: SpoolSession[]; freshPaths: Set<string>; quietHeld: SpoolSession[] } {
  const closed: SpoolSession[] = [];
  const fresh: SpoolSession[] = [];
  const stale: SpoolSession[] = [];
  const quietHeld: SpoolSession[] = [];
  for (const session of sessions) {
    // 明確結束（/session-close）：排最前、不受 quiet hold 影響。已抽完的 spool 在 worker 迴圈計數前就會跳過，
    // 不會佔每輪的 session 名額。
    if (closedPaths.has(session.path)) {
      closed.push(session);
      continue;
    }
    // quiet period：mtime 太新（含時鐘跳動造成的未來 mtime）＝還在聊，本 tick 整個略過；
    // 不動 cursor，等它安靜下來自然落入 fresh 層。
    if (quietPeriodMs > 0 && nowMs - session.mtimeMs < quietPeriodMs) {
      quietHeld.push(session);
      continue;
    }
    if (freshWindowMs > 0 && nowMs - session.mtimeMs <= freshWindowMs) fresh.push(session);
    else stale.push(session);
  }
  const newestFirst = (a: SpoolSession, b: SpoolSession): number => b.mtimeMs - a.mtimeMs || a.path.localeCompare(b.path);
  fresh.sort(newestFirst);
  closed.sort(newestFirst);
  return {
    ordered: [...closed, ...fresh, ...rotateSessionsAfterCursor(stale, cursorPath)],
    // closed 與 fresh 都不推進 round-robin cursor（cursor 只在 stale 層輪流）
    freshPaths: new Set([...closed, ...fresh].map((s) => s.path)),
    quietHeld,
  };
}

async function spoolEndsWithStopSentinel(spoolPath: string): Promise<boolean> {
  try {
    const buffer = await readFile(spoolPath);
    const parsed = readSpoolBuffer(buffer, 0, buffer.length);
    const lastRecord = parsed?.records.at(-1);
    return isNonNegativeInteger(lastRecord?.hwm_offset);
  } catch {
    return false;
  }
}

function handleBlockedAction(
  state: CaptureStateV2,
  retryKey: string,
  chunk: TranscriptChunk,
  sourceContentHash: string,
  category: FailureCategory,
  options: CaptureWorkerOptions,
): void {
  const attemptTime = (options.now?.() ?? new Date()).toISOString();
  const entry = state.retries[retryKey] ?? {
    attempts: 0,
    lastErrorClass: '',
    firstSeenIso: attemptTime,
    lastAttemptIso: '',
    pathHash: chunk.pathHash,
    start: chunk.start,
    end: chunk.end,
    contentHash: sourceContentHash,
    blockedAttempts: 0,
    lastBlockedAtIso: '',
    blockedReason: '',
  };
  entry.blockedAttempts = (entry.blockedAttempts ?? 0) + 1;
  entry.lastBlockedAtIso = attemptTime;
  entry.blockedReason = category;
  entry.lastErrorClass = category;
  state.retries[retryKey] = entry;
}

export async function runCaptureWorkerOnce(
  options: CaptureWorkerOptions
): Promise<CaptureWorkerResult> {
  const env = options.env ?? process.env;
  const root = spoolRoot(env);
  const stdout = options.stdout ?? process.stdout;
  const result = emptyResult();
  const getNowMs = options.nowMs ?? (() => Date.now());
  const budget = tickBudgetMs(env);
  const tickStartMs = getNowMs();
  let windowsThisTick = 0;
  let finalizationAllowed = false;

  try {

  if (options.dbHealthCheck) {
    let healthy = false;
    try {
      healthy = await options.dbHealthCheck(options.db);
    } catch {
      healthy = false;
    }
    if (!healthy) return result;
  }

  const maxBytes = spoolMaxBytes(env);
  const maxWindowBytes = captureMaxWindowBytes(env, options.llm);
  const llmCallReserveMs = llmCallBudgetReserveMs(options.llm);
  // codex 沙箱的 auth.json 副本目錄若因 SIGKILL 未清，每 tick 掃一次（超過 1 小時即刪）；
  // 失敗不影響 tick。
  try {
    sweepOrphanedSandboxStaging(join(root, '..', 'codex-sandbox'), SANDBOX_STAGING_SWEEP_AGE_MS);
  } catch {
    // best-effort
  }
  const totalBytes = await totalSpoolBytes(root);
  result.spoolBytes = totalBytes;
  result.spoolCapPct = maxBytes > 0 ? Math.round((totalBytes / maxBytes) * 100) : 0;
  if (totalBytes > maxBytes) {
    stdout.write(
      `[cc-memory] auto-capture skipped: spool size ${totalBytes} exceeds cap ${maxBytes}\n`
    );
    result.skipped = 1;
    return result;
  }

  finalizationAllowed = true;
  const rawSessions = await listSpoolSessions(root);
  if (rawSessions.length === 0) return result;
  await archiveLegacySidecars(root, getNowMs());
  const cursor = await loadTickCursor(root);
  // Explicit close requests go first and bypass the quiet hold so their pending bytes can catch up.
  // （原本改 mtime=0 會掉到 stale 層，每輪 session 上限一到就永遠輪不到。）
  const closePaths = new Set<string>();
  for (const spool of rawSessions) if (await hasCloseMarker(spool.path)) closePaths.add(spool.path);
  const { ordered: sessions, freshPaths, quietHeld } = orderSessionsForTick(
    rawSessions, cursor, getNowMs(), captureFreshWindowMs(env), captureQuietPeriodMs(env), closePaths,
  );
  if (quietHeld.length > 0) {
    stdout.write(`[cc-memory] auto-capture info: quiet-held=${quietHeld.length}\n`);
  }
  if (sessions.length === 0) return result;
  // fresh 層不推進 round-robin cursor，否則舊 backlog 的輪流位置會被今天的 session 帶著跑。
  const persistCursor = async (spool: SpoolSession): Promise<void> => {
    if (freshPaths.has(spool.path)) return;
    await saveTickCursor(root, spool.path);
  };
  const writerHost = options.writerHost ?? resolveWriterHost();
  const generateEmbedding = options.generateEmbedding ?? defaultGenerateEmbedding;
  const maxSessionsPerTick = captureMaxSessionsPerTick(env);
  const retryMinIntervalMs = captureRetryMinIntervalMs(env);
  const embeddingExpected =
    env.CC_MEMORY_EMBEDDING_EXPECTED === '1' || isEmbeddingConfigured(env);
  let handledSessions = 0;
  const stateWriter = options.stateWriter ?? writeCaptureStateAtomically;
  const maxWindowsPerTick = captureMaxWindowsPerTick(env);

  for (const spool of sessions) {
    if (budget > 0 && getNowMs() - tickStartMs >= budget) {
      if (result.yielded === 0) result.yielded = 1;
      break;
    }
    const nowMs = getNowMs();
    const release = await acquireSpoolLock(spool.path, { env, nowMs });
    if (!release) {
      result.skipped += 1;
      continue;
    }

    try {
      const spoolInfo = await stat(spool.path);
      const snapshotSize = spoolInfo.size;
      const buffer = await readFile(spool.path);
      const statePath = statePathFor(spool.path);
      const state = await loadOrMigrateCaptureState({
        spool,
        buffer,
        snapshotSize,
        nowMs,
        writer: stateWriter,
      });
      if (clearAllCoveredEntries(state)) {
        await stateWriter(statePath, state);
      }
      if (state.spool.cursor > snapshotSize) {
        throw new Error('CAPTURE_STATE_CORRUPT: spool cursor exceeds current generation size');
      }
      if (state.spool.cursor >= snapshotSize) {
        result.skipped += 1;
        const oldEnoughToRotate = getNowMs() - spoolInfo.mtimeMs >= ROTATE_IDLE_MS;
        const hasStopSentinel =
          snapshotSize >= ROTATE_SIZE_BYTES || oldEnoughToRotate
            ? await spoolEndsWithStopSentinel(spool.path)
            : false;
        await maybeRotateCaptureSpool(spool, state, hasStopSentinel, getNowMs());
        continue;
      }
      const snapshotCursor = state.spool.cursor;
      const snapshot = readSpoolBuffer(buffer, snapshotCursor, snapshotSize);
      if (!snapshot) {
        result.skipped += 1;
        continue;
      }
      if (snapshot.records.length === 0 && snapshot.malformedCount > 0) {
        result.malformed += snapshot.malformedCount;
        stdout.write(
          `[cc-memory] auto-capture warning: malformed-spool-lines=${snapshot.malformedCount} session=${spool.sessionIdFromPath}\n`
        );
        state.spool.cursor = snapshot.safeEnd;
        await stateWriter(statePath, state);
        continue;
      }

      const boundaryRecords = snapshot.records.filter(
        (record) => transcriptBoundary(record) !== null
      );
      const candidateCheckpoints = new Map(
        Object.entries(state.transcripts).map(([pathHash, checkpoint]) => [
          pathHash,
          checkpoint.checkpoint,
        ])
      );
      let hasMissingTranscriptPath = false;
      let hasProcessableRange = false;
      for (const record of boundaryRecords) {
        const path = typeof record.transcript_path === 'string' ? record.transcript_path : '';
        if (!path) {
          hasMissingTranscriptPath = true;
          continue;
        }
        const boundary = transcriptBoundary(record)!;
        const pathHash = sha256(path);
        const checkpoint = candidateCheckpoints.get(pathHash);
        if (checkpoint === undefined) {
          candidateCheckpoints.set(pathHash, boundary);
        } else if (boundary > checkpoint) {
          hasProcessableRange = true;
        }
      }
      if (hasMissingTranscriptPath && !hasProcessableRange) {
        for (const [pathHash, checkpoint] of candidateCheckpoints) {
          state.transcripts[pathHash] ??= { checkpoint };
        }
        if (snapshot.malformedCount > 0) {
          result.malformed += snapshot.malformedCount;
          stdout.write(
            `[cc-memory] auto-capture warning: malformed-spool-lines=${snapshot.malformedCount} session=${spool.sessionIdFromPath}\n`
          );
        }
        result.transcriptMissing += 1;
        result.skipped += 1;
        state.spool.cursor = snapshot.safeEnd;
        await stateWriter(statePath, state);
        await persistCursor(spool);
        await maybeRotateCaptureSpool(
          spool,
          state,
          isNonNegativeInteger(snapshot.records.at(-1)?.hwm_offset),
          getNowMs()
        );
        continue;
      }

      if (handledSessions >= maxSessionsPerTick) break;
      handledSessions += 1;
      await persistCursor(spool);

      const sessionId = firstString(snapshot.records, 'session_id') ?? spool.sessionIdFromPath;
      const projectIdBefore = state.projectId;
      const priorRecords = snapshotCursor > 0 ? readSpoolBuffer(buffer, 0, snapshotCursor)?.records ?? [] : [];
      const projectId = await resolveSessionProjectId(
        snapshot.records, priorRecords, spool, sessionId, state, stdout,
      );
      if (state.projectId !== projectIdBefore) await stateWriter(statePath, state);
      const hasStopSentinel = isNonNegativeInteger(snapshot.records.at(-1)?.hwm_offset);
      const outcomeCountBefore =
        result.processed + result.skipped + result.failed + result.deadLettered +
        result.rateLimited + result.malformed + result.parked + result.yielded +
        result.transcriptMissing;

      if (projectId === '__personal__') {
        state.spool.cursor = snapshot.safeEnd;
        await stateWriter(statePath, state);
        result.skipped += 1;
        await maybeRotateCaptureSpool(spool, state, hasStopSentinel, getNowMs());
        continue;
      }

      if (isCaptureLlmDisabled(options.llm)) {
        result.skipped += 1;
        continue;
      }

      if (snapshot.malformedCount > 0) {
        result.malformed += snapshot.malformedCount;
        stdout.write(
          `[cc-memory] auto-capture warning: malformed-spool-lines=${snapshot.malformedCount} session=${sessionId}\n`
        );
      }

      let observedAtOffset = 0;
      let sessionStopped = false;
      let snapshotCompleted = true;
      const processingTime = options.now?.() ?? new Date();
      const spoolRangeStarts: Record<string, number> = {};
      let missingPathReported = false;

      for (let recordIndex = 0; recordIndex < snapshot.records.length; recordIndex += 1) {
        if (budget > 0 && getNowMs() - tickStartMs >= budget) {
          result.yielded += 1;
          sessionStopped = true;
          snapshotCompleted = false;
          break;
        }
        const record = snapshot.records[recordIndex];
        const path = typeof record.transcript_path === 'string' ? record.transcript_path : null;
        const boundary = transcriptBoundary(record);
        if (boundary === null) continue;
        if (!path) {
          if (!missingPathReported) {
            result.transcriptMissing += 1;
            result.skipped += 1;
            missingPathReported = true;
          }
          continue;
        }
        const pathHash = sha256(path);
        const lineOffset = snapshot.lineOffsets[recordIndex] ?? { start: 0, end: 0 };
        if (typeof record.transcript_offset === 'number') {
          spoolRangeStarts[pathHash] = snapshotCursor + lineOffset.start;
        }
        const checkpoint = state.transcripts[pathHash];
        if (!checkpoint) {
          state.transcripts[pathHash] = { checkpoint: boundary };
          if (spoolRangeStarts[pathHash] === undefined) {
            spoolRangeStarts[pathHash] = snapshotCursor + lineOffset.start;
          }
          await stateWriter(statePath, state);
          continue;
        }
        if (boundary <= checkpoint.checkpoint) continue;

        const transcriptBuffer = await readTranscriptBuffer(
          path,
          boundary,
          env.CC_MEMORY_TRANSCRIPT_SNAPSHOT_DIR,
        );
        const missingSourceRetryKey =
          `${pathHash}:${checkpoint.checkpoint}-${boundary}:${TRANSCRIPT_SOURCE_UNAVAILABLE_HASH}`;
        if (!transcriptBuffer || transcriptBuffer.length < boundary) {
          const attemptNow = options.now?.() ?? new Date();
          if (isCaptureRetryHeld(
            state.retries[missingSourceRetryKey],
            attemptNow.getTime(),
            retryMinIntervalMs
          )) {
            result.held += 1;
            const outcomesNow =
              result.processed + result.skipped + result.failed + result.deadLettered +
              result.rateLimited + result.malformed + result.parked + result.yielded +
              result.transcriptMissing;
            if (outcomesNow === outcomeCountBefore) handledSessions -= 1;
            sessionStopped = true;
            snapshotCompleted = false;
            break;
          }
          const attemptTime = attemptNow.toISOString();
          const entry = state.retries[missingSourceRetryKey] ?? {
            attempts: 0,
            lastErrorClass: TRANSCRIPT_SOURCE_UNAVAILABLE_CODE,
            firstSeenIso: attemptTime,
            lastAttemptIso: '',
            pathHash,
            start: checkpoint.checkpoint,
            end: boundary,
            contentHash: TRANSCRIPT_SOURCE_UNAVAILABLE_HASH,
          };
          entry.attempts += 1;
          entry.lastErrorClass = TRANSCRIPT_SOURCE_UNAVAILABLE_CODE;
          entry.lastAttemptIso = attemptTime;
          state.retries[missingSourceRetryKey] = entry;
          await stateWriter(statePath, state);
          result.transcriptMissing += 1;
          stdout.write(
            `[cc-memory] auto-capture warning: transcript-source-unavailable session=${sessionId} source=${pathHash.slice(0, 12)}:${checkpoint.checkpoint}-${boundary} attempts=${entry.attempts}/${RETRY_MAX_ATTEMPTS}\n`
          );
          if (entry.attempts >= RETRY_MAX_ATTEMPTS) {
            const sourceUnavailableError = new CaptureSourceUnavailableError();
            const missingWindow: CaptureWindow = {
              spool,
              records: [record],
              projectId,
              sessionId,
              transcriptPath: null,
              transcript: '',
              spoolOffsetStart: spoolRangeStarts[pathHash] ?? snapshotCursor,
              spoolOffsetEnd: snapshotCursor + lineOffset.end,
              hwmOffsetStart: checkpoint.checkpoint,
              hwmOffsetEnd: boundary,
              processingTime,
              observedAtOffset,
            };
            const created = await writeDeadLetter(root, missingWindow, {
              model: 'none',
              error: sourceUnavailableError,
              pathHash,
              sourceContentHash: TRANSCRIPT_SOURCE_UNAVAILABLE_HASH,
            });
            if (created) result.deadLettered += 1;
            result.parked += 1;
            checkpoint.checkpoint = boundary;
            clearCoveredEntries(state, pathHash, checkpoint.checkpoint);
            await stateWriter(statePath, state);
          }
          sessionStopped = true;
          snapshotCompleted = false;
          break;
        }
        if (state.retries[missingSourceRetryKey]) {
          delete state.retries[missingSourceRetryKey];
          await stateWriter(statePath, state);
        }

        let chunks = splitTranscriptRange(
          path,
          pathHash,
          transcriptBuffer,
          checkpoint.checkpoint,
          boundary,
          maxWindowBytes
        );
        while (chunks.length > 0) {
          if (budget > 0 && getNowMs() - tickStartMs >= budget) {
            result.yielded += 1;
            sessionStopped = true;
            snapshotCompleted = false;
            break;
          }
          const chunk = chunks.shift()!;
          const prioritizedChunks = prioritizePersistedSplitBoundary(
            chunk,
            state.splitHints,
            transcriptBuffer
          );
          if (prioritizedChunks) {
            chunks = [...prioritizedChunks, ...chunks];
            continue;
          }
          const transcript = stripInjectionMarkerLines(chunk.raw.toString('utf8'));
          const sourceContentHash = sha256(chunk.raw);
          const retryKey = `${chunk.pathHash}:${chunk.start}-${chunk.end}:${sourceContentHash}`;
          const existingSplitHint = state.splitHints[retryKey];
          if (existingSplitHint) {
            const smallerChunks = splitTranscriptChunk(chunk);
            if (smallerChunks) {
              chunks = [...smallerChunks, ...chunks];
              continue;
            }
            delete state.splitHints[retryKey];
            await stateWriter(statePath, state);
          }
          const chunkWindow: CaptureWindow = {
            spool,
            records: [record],
            projectId,
            sessionId,
            transcriptPath: chunk.path,
            transcript,
            spoolOffsetStart: spoolRangeStarts[pathHash] ?? snapshotCursor,
            spoolOffsetEnd: snapshotCursor + lineOffset.end,
            hwmOffsetStart: chunk.start,
            hwmOffsetEnd: chunk.end,
            processingTime,
            observedAtOffset,
          };

          if (transcript.trim().length === 0) {
            checkpoint.checkpoint = chunk.end;
            clearCoveredEntries(state, chunk.pathHash, checkpoint.checkpoint);
            await stateWriter(statePath, state);
            result.skipped += 1;
            continue;
          }

          const attemptNow = options.now?.() ?? new Date();
          if (isCaptureRetryHeld(
            state.retries[retryKey],
            attemptNow.getTime(),
            retryMinIntervalMs
          )) {
            result.held += 1;
            const outcomesNow =
              result.processed + result.skipped + result.failed + result.deadLettered +
              result.rateLimited + result.malformed + result.parked + result.yielded +
              result.transcriptMissing;
            if (outcomesNow === outcomeCountBefore) handledSessions -= 1;
            sessionStopped = true;
            snapshotCompleted = false;
            break;
          }

          // Window limit check (increment deferred until budget check passes)
          if (windowsThisTick >= maxWindowsPerTick) {
            result.yielded += 1;
            sessionStopped = true;
            snapshotCompleted = false;
            break;
          }

          let rawResponse: CaptureLlmRawResponse | null = null;
          let extraction: CaptureLlmExtraction | null = null;
          let terminalError: unknown = null;
          let terminalRawResponse: CaptureLlmRawResponse | null = null;
          let runtimeStopped = false;
          let promptSplit = false;
          let wasBlocked = false;
          // Load pendingRetryProvider from state for cross-tick continuation
          let retryProvider: string | undefined =
            state.retries[retryKey]?.pendingRetryProvider ?? undefined;
          // 接力摘要：每個窗口抽取前撈一次（同 tick 前一窗剛寫的 rollup 也要接到）。
          const priorLookup = await loadPriorSessionSummary(
            options.db, chunkWindow.projectId, chunkWindow.sessionId
          );
          if (priorLookup.kind === 'merged') {
            // 同鍵 rollup 已被 Step C 併到別的專案：不叫 LLM、不動 checkpoint／cursor，本 session 本 tick 到此為止。
            // info 行（supervisor 忽略），不算失敗——舊 backlog 去留是 Step C 的既定決定。
            stdout.write(
              `[cc-memory] auto-capture info: merged-rollup-skip session=${chunkWindow.sessionId} project=${chunkWindow.projectId} merged_into=${priorLookup.mergedInto}\n`
            );
            result.skipped += 1;
            sessionStopped = true;
            snapshotCompleted = false;
            break;
          }
          const priorSummary = priorLookup.kind === 'active' ? priorLookup.summary : undefined;
          for (let attempt = 0; attempt < 2; attempt += 1) {
            // Use provider-specific budget when forcing a specific provider
            const effectiveReserveMs = retryProvider
              ? llmCallBudgetReserveMs(options.llm, retryProvider)
              : llmCallReserveMs;
            if (
              budget > 0 &&
              effectiveReserveMs > 0 &&
              getNowMs() - tickStartMs + effectiveReserveMs > budget
            ) {
              // If we have a pending retryProvider, persist it for the next tick
              if (retryProvider) {
                const entry = state.retries[retryKey] ?? {
                  attempts: 0,
                  lastErrorClass: '',
                  firstSeenIso: (options.now?.() ?? new Date()).toISOString(),
                  lastAttemptIso: '',
                  pathHash: chunk.pathHash,
                  start: chunk.start,
                  end: chunk.end,
                  contentHash: sourceContentHash,
                  blockedAttempts: 0,
                  lastBlockedAtIso: '',
                  blockedReason: '',
                };
                entry.pendingRetryProvider = retryProvider;
                state.retries[retryKey] = entry;
                await stateWriter(statePath, state);
              }
              result.yielded += 1;
              runtimeStopped = true;
              break;
            }
            // Count window only after budget check passes and before first extract
            if (attempt === 0) {
              windowsThisTick += 1;
            }
            const retryPromptPrefix =
              attempt === 0 && !retryProvider ? undefined : MALFORMED_JSON_RETRY_PROMPT_PREFIX;
            const extractOptions = retryProvider ? { forceProvider: retryProvider } : undefined;
            let attemptRawResponse: CaptureLlmRawResponse | null = null;
            try {
              attemptRawResponse = await options.llm.extract({
                projectId: chunkWindow.projectId,
                sessionId: chunkWindow.sessionId,
                transcript: chunkWindow.transcript,
                spoolOffsetStart: chunkWindow.spoolOffsetStart,
                spoolOffsetEnd: chunkWindow.spoolOffsetEnd,
                hwmOffsetStart: chunkWindow.hwmOffsetStart,
                hwmOffsetEnd: chunkWindow.hwmOffsetEnd,
                ...(retryPromptPrefix ? { retryPromptPrefix } : {}),
                ...(priorSummary ? { priorSummary } : {}),
              }, extractOptions);
              const attemptExtraction = parseCaptureLlmExtraction(attemptRawResponse);
              rawResponse = attemptRawResponse;
              extraction = attemptExtraction;
              // Clear pendingRetryProvider on success
              if (state.retries[retryKey]?.pendingRetryProvider) {
                delete state.retries[retryKey].pendingRetryProvider;
                await stateWriter(statePath, state);
              }
              retryProvider = undefined;
              break;
            } catch (error) {
              // Clear pendingRetryProvider on both success and failure (prevents P→F→F→P cycle)
              if (state.retries[retryKey]?.pendingRetryProvider) {
                delete state.retries[retryKey].pendingRetryProvider;
                await stateWriter(statePath, state);
              }
              retryProvider = undefined;

              const category: FailureCategory = toFailureCategory(error);
              countLlmFailure(result, category);
              const timeoutSubtype =
                error instanceof CaptureLlmValidationError && typeof error.details.timeoutSubtype === 'string'
                  ? error.details.timeoutSubtype
                  : undefined;
              const action = toWorkerAction(category, { timeoutSubtype });
              // Capture retryProvider from error details for next attempt
              // but NOT if the retry is already exhausted (forced-provider call failed)
              const retryExhausted =
                error instanceof CaptureLlmValidationError && error.details.retryExhausted === true;
              const errorRetryProvider =
                !retryExhausted &&
                error instanceof CaptureLlmValidationError && typeof error.details.retryProvider === 'string'
                  ? error.details.retryProvider
                  : undefined;
              switch (action) {
                case 'retry-malformed': {
                  if (attempt === 0 && !retryExhausted) {
                    result.llmRetries += 1;
                    retryProvider = errorRetryProvider;
                    continue;
                  }
                  // attempt >= 1: fall through to terminal
                  terminalError = error;
                  terminalRawResponse = attemptRawResponse;
                  break;
                }
                case 'disabled': {
                  stdout.write(
                    formatCaptureLlmDisabledWarning(
                      error instanceof CaptureLlmValidationError && typeof error.details.provider === 'string'
                        ? error.details.provider
                        : 'unknown',
                      error instanceof Error ? error.message : String(error)
                    )
                  );
                  result.skipped += 1;
                  runtimeStopped = true;
                  break;
                }
                case 'rate-limited': {
                  result.rateLimited += 1;
                  runtimeStopped = true;
                  break;
                }
                case 'split': {
                  const smallerChunks = splitTranscriptChunk(chunk);
                  if (smallerChunks) {
                    chunks = [...smallerChunks, ...chunks];
                    state.splitHints[retryKey] = {
                      pathHash: chunk.pathHash,
                      start: chunk.start,
                      end: chunk.end,
                      contentHash: sourceContentHash,
                    };
                    await stateWriter(statePath, state);
                    promptSplit = true;
                    break;
                  }
                  // Cannot split further: check alternateCategory
                  const alternateCategory: FailureCategory | undefined =
                    error instanceof CaptureLlmValidationError &&
                    typeof error.details.alternateCategory === 'string'
                      ? (error.details.alternateCategory as FailureCategory)
                      : undefined;
                  if (alternateCategory) {
                    const altAction = toWorkerAction(alternateCategory);
                    if (altAction === 'rate-limited' || altAction === 'disabled' || altAction === 'blocked') {
                      // Non-destructive: skip this tick, data not abandoned
                      result.blocked += 1;
                      wasBlocked = true;
                      handleBlockedAction(state, retryKey, chunk, sourceContentHash, alternateCategory, options);
                      runtimeStopped = true;
                      break;
                    }
                    // Destructive alternate (terminal/exit-nonzero) → terminal retry
                    terminalError = error;
                    terminalRawResponse = attemptRawResponse;
                    break;
                  }
                  // No alternateCategory → blocked
                  result.blocked += 1;
                  wasBlocked = true;
                  handleBlockedAction(state, retryKey, chunk, sourceContentHash, category, options);
                  runtimeStopped = true;
                  break;
                }
                case 'blocked': {
                  result.blocked += 1;
                  wasBlocked = true;
                  handleBlockedAction(state, retryKey, chunk, sourceContentHash, category, options);
                  runtimeStopped = true;
                  break;
                }
                case 'terminal':
                default: {
                  terminalError = error;
                  terminalRawResponse = attemptRawResponse;
                  break;
                }
              }
              break;
            }
          }
          if (promptSplit) continue;
          if (runtimeStopped) {
            // For blocked action: persist state and check dead-letter threshold
            const blockedEntry = wasBlocked ? state.retries[retryKey] : undefined;
            if (blockedEntry && (blockedEntry.blockedAttempts ?? 0) > 0) {
              await stateWriter(statePath, state);
              const blockedCount = blockedEntry.blockedAttempts ?? 0;
              stdout.write(
                `[cc-memory] auto-capture warning: blocked session=${sessionId} ` +
                  `source=${chunk.pathHash.slice(0, 12)}:${chunk.start}-${chunk.end} ` +
                  `reason=${blockedEntry.blockedReason ?? 'unknown'} blocked=${blockedCount}/${RETRY_MAX_ATTEMPTS}\n`
              );
              if (blockedCount > RETRY_MAX_ATTEMPTS) {
                const created = await writeDeadLetter(root, chunkWindow, {
                  model: options.llm.model,
                  error: new Error(`blocked after ${blockedCount} attempts: ${blockedEntry.blockedReason ?? 'unknown'}`),
                  legacyRawText: undefined,
                  llmRawOutput: undefined,
                  pathHash: chunk.pathHash,
                  sourceContentHash,
                });
                if (created) result.deadLettered += 1;
                result.parked += 1;
                checkpoint.checkpoint = chunk.end;
                clearCoveredEntries(state, chunk.pathHash, checkpoint.checkpoint);
                await stateWriter(statePath, state);
                stdout.write(
                  `[cc-memory] auto-capture warning: parked-window session=${sessionId} source=${chunk.pathHash.slice(0, 12)}:${chunk.start}-${chunk.end} blocked=${blockedCount}\n`
                );
              }
            }
            sessionStopped = true;
            snapshotCompleted = false;
            break;
          }

          if (terminalError) {
            const attemptTime = (options.now?.() ?? new Date()).toISOString();
            const entry = state.retries[retryKey] ?? {
              attempts: 0,
              lastErrorClass: '',
              firstSeenIso: attemptTime,
              lastAttemptIso: '',
              pathHash: chunk.pathHash,
              start: chunk.start,
              end: chunk.end,
              contentHash: sourceContentHash,
              blockedAttempts: 0,
              lastBlockedAtIso: '',
              blockedReason: '',
            };
            entry.attempts += 1;
            entry.lastErrorClass = llmErrorCode(terminalError);
            entry.lastAttemptIso = attemptTime;
            state.retries[retryKey] = entry;
            await stateWriter(statePath, state);
            stdout.write(
              `[cc-memory] auto-capture warning: retry-pending session=${sessionId} ` +
                `source=${chunk.pathHash.slice(0, 12)}:${chunk.start}-${chunk.end} ` +
                `error=${entry.lastErrorClass} attempts=${entry.attempts}/${RETRY_MAX_ATTEMPTS}\n`
            );

            if (entry.attempts >= RETRY_MAX_ATTEMPTS) {
              const created = await writeDeadLetter(root, chunkWindow, {
                model: terminalError instanceof CaptureLlmValidationError && typeof terminalError.details.model === 'string'
                  ? terminalError.details.model
                  : terminalRawResponse?.model ?? options.llm.model,
                error: terminalError,
                legacyRawText: (terminalError as { text?: string }).text,
                llmRawOutput: terminalRawResponse?.text ?? llmRawOutputFromError(terminalError),
                pathHash: chunk.pathHash,
                sourceContentHash,
              });
              if (created) result.deadLettered += 1;
              result.parked += 1;
              checkpoint.checkpoint = chunk.end;
              clearCoveredEntries(state, chunk.pathHash, checkpoint.checkpoint);
              await stateWriter(statePath, state);
              stdout.write(
                `[cc-memory] auto-capture warning: parked-window session=${sessionId} source=${chunk.pathHash.slice(0, 12)}:${chunk.start}-${chunk.end} attempts=${RETRY_MAX_ATTEMPTS}\n`
              );
            }
            sessionStopped = true;
            snapshotCompleted = false;
            break;
          }

          if (!rawResponse || !extraction) {
            sessionStopped = true;
            snapshotCompleted = false;
            break;
          }

          try {
            const summaryGuardOff = (env.CC_CAPTURE_SUMMARY_GUARD ?? '').toLowerCase();
            const summaryGuardEnabled = summaryGuardOff !== 'off' && summaryGuardOff !== '0' && summaryGuardOff !== 'false';
            // Persist intent BEFORE commit: a crash after DB success must not lose finalization.
            // Failed writes retain a harmless marker; readiness + active-rollup checks gate the LLM.
            if (finalizeQuietMs(env) > 0) await enrollFinalization(spool.path, chunkWindow.projectId, chunkWindow.sessionId);
            const writeResult = await options.db.transaction((tx: DbClient) =>
              writeCaptureWindow(tx, chunkWindow, extraction, rawResponse, {
                path_hash: chunk.pathHash,
                start: chunk.start,
                end: chunk.end,
              }, {
                writerHost,
                generateEmbedding,
                embeddingExpected,
                summaryGuardEnabled,
                priorSummaryText: priorSummary?.summary ?? null,
                stdout,
              })
            );
            result.processed += 1;
            result.observationsWritten += writeResult.observationsWritten;
            result.rollupsWritten += writeResult.rollupsWritten;
            result.embeddingFailed += writeResult.embeddingFailed ?? 0;
            observedAtOffset += extraction.observations.length;
            checkpoint.checkpoint = chunk.end;
            clearCoveredEntries(state, chunk.pathHash, checkpoint.checkpoint);
            await stateWriter(statePath, state);
          } catch (error) {
            // 2026-09-03：原本靜默吞掉，journal 只看得到 failed=1 無法診斷；只印錯誤類別／碼／首行摘要，
            // 不印 query params（drizzle 的 "Failed query … params: …" 會夾帶 observation 內容）
            const message = summarizeDbWriteError(error);
            stdout.write(
              `[cc-memory] auto-capture warning: db-write-failed session=${sessionId} project=${chunkWindow.projectId} source=${chunk.pathHash.slice(0, 12)}:${chunk.start}-${chunk.end} error=${message}\n`
            );
            result.failed += 1;
            result.failDb += 1;
            sessionStopped = true;
            snapshotCompleted = false;
            break;
          }
        }
        if (sessionStopped) break;
      }

      if (snapshotCompleted && !sessionStopped) {
        const outcomeCountAfter =
          result.processed + result.skipped + result.failed + result.deadLettered +
          result.rateLimited + result.malformed + result.parked + result.yielded +
          result.transcriptMissing;
        if (outcomeCountAfter === outcomeCountBefore) result.skipped += 1;
        state.spool.cursor = snapshot.safeEnd;
        await stateWriter(statePath, state);
        await maybeRotateCaptureSpool(spool, state, hasStopSentinel, getNowMs());
      }
    } catch (error) {
      result.failed += 1;
      result.failOther += 1;
      const message = error instanceof Error ? error.message : String(error);
      stdout.write(
        `[cc-memory] auto-capture warning: worker-session-failed session=${spool.sessionIdFromPath} error=${message}\n`
      );
    } finally {
      await release();
    }
  }

  } catch (fatalErr) {
    // D1b: capture fatal error, telemetry still flows via result
    result.fatalError = fatalErr instanceof Error ? fatalErr.message : String(fatalErr);
  } finally {
    try {
      if (finalizationAllowed) await runFinalizers({
        root, env, nowMs: getNowMs,
        hasBudget: () => budget === 0 || getNowMs() - tickStartMs + llmCallBudgetReserveMs(options.llm) <= budget,
        acquireLock: (path) => acquireSpoolLock(path, { env, nowMs: getNowMs() }),
        finalize: (input) => finalizeSession({ ...input, db: options.db, llm: options.llm,
          env, nowMs: getNowMs,
          hasBudget: () => budget === 0 || getNowMs() - tickStartMs + llmCallBudgetReserveMs(options.llm) <= budget,
          generateEmbedding: options.generateEmbedding ?? defaultGenerateEmbedding }),
        report: (status) => {
          if (status === 'finalized') result.rollupsWritten += 1;
          if (status === 'failed') { result.failed += 1; result.failOther += 1; }
          if (status !== 'skipped') stdout.write(`[cc-memory] session-finalize: ${status}\n`);
        },
      });
    } catch { result.failed += 1; result.failOther += 1; }
    // D1b: takeTelemetry exactly once in function-level finally
    result.windows = windowsThisTick;
    const telemetry = options.llm.takeTelemetry();
    result.primaryProvider = telemetry.primaryProvider;
    result.primarySuccess += telemetry.primarySuccess;
    result.fallbackSuccess += telemetry.fallbackSuccess;
    result.fallbackFailed += telemetry.fallbackFailed;
  }

  return result;
}

// ---------------------------------------------------------------------------
// Dead-letter replay（死信重跑）
//
// parked window 在主迴圈裡 checkpoint 已越過該區間、retry entry 已清；這裡只重做
// 「抽取 → 寫 DB」，不碰 capture-state 檔。呼叫端負責找到 transcript 原始位元組。
// ---------------------------------------------------------------------------

export interface ReplayCaptureWindowInput {
  db: DbClient;
  llm: CaptureLlmAdapter;
  projectId: string;
  sessionId: string;
  transcriptPath: string;
  /** transcript 在 [hwmOffset.start, hwmOffset.end) 的原始位元組 */
  raw: Buffer;
  spoolOffset: { start: number; end: number };
  hwmOffset: { start: number; end: number };
  source: { path_hash: string; start: number; end: number; content_hash: string | null };
  writerHost?: string;
  generateEmbedding?: (text: string) => Promise<number[] | null>;
  embeddingExpected?: boolean;
  now?: () => Date;
  stdout?: { write(chunk: string): unknown };
  env?: Record<string, string | undefined>;
}

export type ReplayCaptureWindowResult =
  | {
      status: 'written';
      model: string;
      observationsWritten: number;
      rollupsWritten: number;
      embeddingFailed: number;
    }
  | {
      status: 'skipped';
      reason:
        | 'content-hash-mismatch'
        | 'empty-transcript'
        | 'already-covered'
        | 'session-merged'
        | 'later-rollup-exists'
        | 'rollup-order-unknown';
    }
  | { status: 'failed'; errorCode: string; message: string };

/**
 * 死信回填能不能安全接在既有 rollup 後面：只用對話檔範圍（path_hash＋位移）判斷，不用 spool 位移
 * （spool 檔輪替後位移歸零，跨世代比不得）。
 * - 'ok'：rollup 沒有任何來源範圍比這段更晚（含這段本身已被涵蓋，交給 writeCaptureWindow 回 already-covered）。
 * - 'later-rollup-exists'：同一對話檔已有位移更後面的內容被摘要過。
 * - 'rollup-order-unknown'：rollup 沒記來源（2026-09 前的舊列，正式 DB 有 198 筆）或只記別的對話檔，先後不可知。
 */
export function replayOrderAgainstRollup(
  rollupSources: TranscriptSourceRange[],
  window: { path_hash: string; start: number; end: number },
): 'ok' | 'later-rollup-exists' | 'rollup-order-unknown' {
  if (rollupSources.some((s) => s.path_hash === window.path_hash && s.start <= window.start && s.end >= window.end)) {
    return 'ok';
  }
  if (rollupSources.length === 0) return 'rollup-order-unknown';
  const samePath = rollupSources.filter((s) => s.path_hash === window.path_hash);
  if (samePath.length !== rollupSources.length) return 'rollup-order-unknown';
  if (samePath.some((s) => s.end > window.start)) return 'later-rollup-exists';
  return 'ok';
}

export async function replayCaptureWindow(
  input: ReplayCaptureWindowInput
): Promise<ReplayCaptureWindowResult> {
  if (input.source.content_hash && sha256(input.raw) !== input.source.content_hash) {
    return { status: 'skipped', reason: 'content-hash-mismatch' };
  }
  const transcript = stripInjectionMarkerLines(input.raw.toString('utf8'));
  if (transcript.trim().length === 0) {
    return { status: 'skipped', reason: 'empty-transcript' };
  }
  const window: CaptureWindow = {
    spool: {
      projectDir: '',
      projectIdFromPath: input.projectId,
      sessionIdFromPath: input.sessionId,
      path: '',
      mtimeMs: 0,
    },
    records: [],
    projectId: input.projectId,
    sessionId: input.sessionId,
    transcriptPath: input.transcriptPath,
    transcript,
    spoolOffsetStart: input.spoolOffset.start,
    spoolOffsetEnd: input.spoolOffset.end,
    hwmOffsetStart: input.hwmOffset.start,
    hwmOffsetEnd: input.hwmOffset.end,
    processingTime: input.now?.() ?? new Date(),
  };

  // Load prior summary so the replay path gets the same cumulative context
  // and summary guard protection as the main capture path.
  const priorLookup = await loadPriorSessionSummary(input.db, input.projectId, input.sessionId);
  if (priorLookup.kind === 'merged') {
    // 與 live worker 同一條 fail-closed：同鍵 rollup 已被 Step C 併到別的專案（archived＋merged_into），
    // 再寫會在舊專案復活一筆 active rollup。不叫 LLM、不寫 DB；呼叫端不得改名死信。
    input.stdout?.write(
      `[cc-memory] replay info: merged-rollup-skip session=${input.sessionId} project=${input.projectId} merged_into=${priorLookup.mergedInto}\n`
    );
    return { status: 'skipped', reason: 'session-merged' };
  }
  if (priorLookup.kind === 'error') {
    // 查不到就不猜：若其實是 merged，寫下去會復活舊專案 rollup。死信留著下次再來。
    return { status: 'failed', errorCode: 'PRIOR_LOOKUP_FAILED', message: priorLookup.message };
  }
  if (priorLookup.kind === 'active') {
    const order = replayOrderAgainstRollup(priorLookup.transcriptSources, input.source);
    if (order !== 'ok') {
      // 既有 rollup 已涵蓋比這張死信更晚的內容（或無法判斷先後）：現在回填會把「較晚摘要」當成較早摘要
      // 餵給 LLM，decisions／next_steps 可能被舊狀態蓋掉（守衛只比長度，擋不住）。fail-closed，
      // 留給「只寫 observations＋標記重建摘要」的後續功能處理。
      input.stdout?.write(
        `[cc-memory] replay info: ${order} session=${input.sessionId} project=${input.projectId} source=${input.source.path_hash.slice(0, 12)}:${input.source.start}-${input.source.end} rollup_sources=${priorLookup.transcriptSources.length}\n`
      );
      return { status: 'skipped', reason: order };
    }
  }
  const priorSummary = priorLookup.kind === 'active' ? priorLookup.summary : undefined;

  let rawResponse: CaptureLlmRawResponse;
  let extraction: CaptureLlmExtraction;
  try {
    rawResponse = await input.llm.extract({
      projectId: window.projectId,
      sessionId: window.sessionId,
      transcript: window.transcript,
      spoolOffsetStart: window.spoolOffsetStart,
      spoolOffsetEnd: window.spoolOffsetEnd,
      hwmOffsetStart: window.hwmOffsetStart,
      hwmOffsetEnd: window.hwmOffsetEnd,
      ...(priorSummary ? { priorSummary } : {}),
    });
    extraction = parseCaptureLlmExtraction(rawResponse);
  } catch (error) {
    return { status: 'failed', errorCode: llmErrorCode(error), message: llmErrorMessage(error) };
  }

  const env = input.env ?? process.env;
  const summaryGuardOff = (env.CC_CAPTURE_SUMMARY_GUARD ?? '').toLowerCase();
  const summaryGuardEnabled = summaryGuardOff !== 'off' && summaryGuardOff !== '0' && summaryGuardOff !== 'false';

  const source: TranscriptSourceRange = {
    path_hash: input.source.path_hash,
    start: input.source.start,
    end: input.source.end,
  };
  try {
    const writeResult = await input.db.transaction((tx: DbClient) =>
      writeCaptureWindow(tx, window, extraction, rawResponse, source, {
        writerHost: input.writerHost ?? resolveWriterHost(),
        generateEmbedding: input.generateEmbedding ?? defaultGenerateEmbedding,
        embeddingExpected: input.embeddingExpected ?? false,
        summaryGuardEnabled,
        priorSummaryText: priorSummary?.summary ?? null,
        stdout: input.stdout,
      })
    );
    if (writeResult.replayed) return { status: 'skipped', reason: 'already-covered' };
    return {
      status: 'written',
      model: rawResponse.model,
      observationsWritten: writeResult.observationsWritten,
      rollupsWritten: writeResult.rollupsWritten,
      embeddingFailed: writeResult.embeddingFailed,
    };
  } catch (error) {
    return { status: 'failed', errorCode: 'DB_WRITE_FAILED', message: summarizeDbWriteError(error) };
  }
}
