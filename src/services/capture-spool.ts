// src/services/capture-spool.ts
//
// CC-memory v0.5 M2a local hook spool append service.

import { chmod, mkdir, open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export const DEFAULT_CAPTURE_SKIP_TOOLS = [
  'ListMcpResourcesTool',
  'SlashCommand',
  'Skill',
  'TodoWrite',
  'AskUserQuestion',
] as const;

export interface CaptureThinEvent {
  session_id: string;
  project_id: string;
  tool_name: string;
  timestamp: string;
  transcript_path: string;
  transcript_offset: number;
}

export interface CaptureStopSentinel {
  project_id: string;
  session_id: string;
  timestamp: string;
  transcript_path: string;
  hwm_offset: number;
}

export interface CaptureSpoolOptions {
  env?: Record<string, string | undefined>;
}

export interface CaptureSpoolAppendResult {
  success: boolean;
  skipped?: boolean;
  path?: string;
  reason?: string;
}

const DEFAULT_SPOOL_DIR = join(homedir(), '.cache', 'cc-memory', 'spool');
const SAFE_SEGMENT_CHAR = /^[A-Za-z0-9-]$/;
// 單一檔名常見上限 255 位元組；編碼結果全是 ASCII（字元數＝位元組數）。只截短本來就建不起來的名稱，
// 以前建得起來的名稱（≤255）一個都不改。session 檔另有後綴，但 session id 實際都是 36 字元的 UUID。
const SPOOL_SEGMENT_MAX = 255;
const SPOOL_SEGMENT_PREFIX_MAX = SPOOL_SEGMENT_MAX - '_uz'.length - 16;

/**
 * spool 目錄／檔名編碼（與 hooks/capture-common.sh 的 sanitize_segment 同構）。
 * `[A-Za-z0-9.-]` 原樣；`_` 後面接 `u` 時編成 `_u005f`（否則原樣）；第一個字元若是 `.` 編成 `_u002e`；
 * 其餘字元的每個 UTF-16 code unit 編成 `_uXXXX`（固定 4 位十六進位）：BMP 字元一段，BMP 以外拆成代理對兩段
 * （`😀` → `_ud83d_ude00`）；空字串 → `unknown`。
 * 每個 `_u` 後面剛好 4 位，所以是單射、可由 decodeSpoolSegment 完整解回（唯一刻意重疊：空字串與字面 `unknown`）。
 * 舊版（2026-12 前）BMP 外字元寫成不定長碼位（`😀`→`_u1f600`），會與其他 id 撞名；那些舊目錄不會自動搬。
 * 不 trim（與 bash 端一致；舊版 trim + 一律換 `_` 會讓不同中文名崩塌成同一目錄）。
 * 長度上限：編碼結果超過 255 字元時，保留不超過 236 字元的開頭（只在字元邊界切，不切斷 `_uXXXX`），
 * 後面接 `_uz` 加 16 位十六進位指紋（完整原名正向、反向各算一次 32 位 FNV-1a，以碼位為單位，兩次起始值不同）。
 * 沒超過的名稱裡不會出現 `_uz`（`_u` 後面一定是 4 位十六進位），所以截短與沒截短的名稱不會撞；
 * 兩個長名稱只有開頭與 64 位指紋都相同才會撞。截短的名稱解不回原名。
 */
export function sanitizeSpoolSegment(value: string): string {
  const chars = Array.from(value);
  let out = '';
  let cut = 0;
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    if (ch === '_') {
      out += chars[i + 1] === 'u' ? '_u005f' : '_';
    } else if (ch === '.') {
      out += out.length === 0 ? '_u002e' : '.';
    } else if (SAFE_SEGMENT_CHAR.test(ch)) {
      out += ch;
    } else {
      for (let j = 0; j < ch.length; j++) {
        out += `_u${ch.charCodeAt(j).toString(16).padStart(4, '0')}`;
      }
    }
    if (out.length <= SPOOL_SEGMENT_PREFIX_MAX) cut = out.length;
  }
  if (out.length > SPOOL_SEGMENT_MAX) {
    out = `${out.slice(0, cut)}_uz${fnv1a32(chars, 0x811c9dc5)}${fnv1a32([...chars].reverse(), 0x5bd1e995)}`;
  }
  return out.length === 0 ? 'unknown' : out;
}

/** FNV-1a 32-bit over Unicode code points; same arithmetic as fnv1a32 in hooks/capture-common.sh. */
function fnv1a32(chars: readonly string[], basis: number): string {
  let hash = basis;
  for (const ch of chars) {
    hash = Math.imul(hash ^ (ch.codePointAt(0) ?? 0), 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

/**
 * spool 目錄名 → 原始 project_id（sanitizeSpoolSegment 的反函數）。
 * 每個 `_uXXXX` 解成一個 UTF-16 code unit，相鄰的高低代理自然合回原字（`_ud83d_ude00` → `😀`）。
 * `unknown` 原樣回傳（空字串與字面 `unknown` 無法區分）。
 * 舊格式目錄名（2026-12 前建、BMP 外字元寫成不定長碼位，如 `_u1f600`）解不回原名：照固定 4 位讀，得到 `U+1F60`+`0`。
 * worker 只在記錄行與 state 都拿不到 project_id 時才用它；解碼結果不寫進 state，
 * 所以一直沒有記錄行 id 的檔每次處理都會再走這條路。
 * 截短過的名稱（結尾 `_uz` 加 16 位指紋）只解得回開頭那段，指紋原樣留著；
 * 只有整場都沒有記錄行 project_id 時（例：只有 Stop 記號）才會用到這個不完整的名稱。
 */
export function decodeSpoolSegment(value: string): string {
  return value.replace(/_u([0-9a-f]{4})/g, (_whole, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
}

function spoolRoot(env: Record<string, string | undefined>): string {
  const configured = env.CC_MEMORY_SPOOL_DIR?.trim();
  return resolve(configured && configured.length > 0 ? configured : DEFAULT_SPOOL_DIR);
}

export function resolveCaptureSpoolPath(
  projectId: string,
  sessionId: string,
  options: CaptureSpoolOptions = {}
): string {
  const env = options.env ?? process.env;
  const root = spoolRoot(env);
  const project = sanitizeSpoolSegment(projectId);
  const session = sanitizeSpoolSegment(sessionId);
  return join(root, project, `${session}.jsonl`);
}

async function ensureSpoolDirectories(root: string, projectDir: string): Promise<void> {
  await mkdir(projectDir, { recursive: true, mode: 0o700 });
  await chmod(root, 0o700);
  await chmod(projectDir, 0o700);
}

async function appendJsonLine(path: string, value: Record<string, unknown>): Promise<void> {
  const handle = await open(path, 'a', 0o600);
  try {
    await handle.write(`${JSON.stringify(value)}\n`);
  } finally {
    await handle.close();
  }
  await chmod(path, 0o600);
}

function errorReason(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

export async function appendCaptureEvent(
  event: CaptureThinEvent,
  options: CaptureSpoolOptions = {}
): Promise<CaptureSpoolAppendResult> {
  const env = options.env ?? process.env;
  const root = spoolRoot(env);
  const project = sanitizeSpoolSegment(event.project_id);
  const session = sanitizeSpoolSegment(event.session_id);
  const projectDir = join(root, project);
  const path = join(projectDir, `${session}.jsonl`);

  try {
    await ensureSpoolDirectories(root, projectDir);
    await appendJsonLine(path, {
      session_id: event.session_id,
      project_id: event.project_id,
      tool_name: event.tool_name,
      timestamp: event.timestamp,
      transcript_path: event.transcript_path,
      transcript_offset: event.transcript_offset,
    });
    return { success: true, path };
  } catch (error) {
    return { success: true, path, reason: errorReason(error) };
  }
}

export async function appendStopSentinel(
  sentinel: CaptureStopSentinel,
  options: CaptureSpoolOptions = {}
): Promise<CaptureSpoolAppendResult> {
  const env = options.env ?? process.env;
  const root = spoolRoot(env);
  const project = sanitizeSpoolSegment(sentinel.project_id);
  const session = sanitizeSpoolSegment(sentinel.session_id);
  const projectDir = join(root, project);
  const path = join(projectDir, `${session}.jsonl`);

  try {
    await ensureSpoolDirectories(root, projectDir);
    await appendJsonLine(path, {
      transcript_path: sentinel.transcript_path,
      hwm_offset: sentinel.hwm_offset,
    });
    return { success: true, path };
  } catch (error) {
    return { success: true, path, reason: errorReason(error) };
  }
}

export function loadCaptureSkipTools(
  env: Record<string, string | undefined> = process.env
): ReadonlySet<string> {
  const configured = env.CC_MEMORY_SKIP_TOOLS;
  const source =
    typeof configured === 'string' ? configured : DEFAULT_CAPTURE_SKIP_TOOLS.join(',');
  const entries = source
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  return new Set(entries);
}

export function shouldSkipCaptureTool(
  toolName: string,
  env: Record<string, string | undefined> = process.env
): boolean {
  return loadCaptureSkipTools(env).has(toolName);
}
