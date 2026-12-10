/**
 * 觀察記錄「發生時間」來源（2026-12-10）。
 *
 * 補舊帳（drain）重讀幾週前的對話時，observed_at 原本一律是抽取當下的 processingTime，
 * 舊對話全擠到補帳那幾天。這裡改用窗口涵蓋的對話內容本身的時間：
 *   1. 窗口 transcript（原始 jsonl 行）裡最晚的有效頂層 `timestamp`
 *      （Claude Code 與 Codex rollout 都是頂層 ISO 字串，例 `2026-10-17T01:27:22.123Z`）；
 *   2. 觸發該窗口的 spool 記錄行 `timestamp`（hook 以 `%Y-%m-%dT%H:%M:%S%z` 寫，偏移量沒有冒號）；
 *      live worker 每窗只帶觸發它的那一筆記錄行；Stop sentinel 沒有 timestamp；
 *   3. 都沒有 → processingTime（即時抽取原本的行為）。
 * 任何晚於 processingTime 的時間視為時鐘錯亂，直接略過。
 * 2026-07-06 定案「禁止抄 transcript timestamp」的理由是 session 內先後順序（timestamp 會倒退）；
 * 這裡由 planWindowObservedAt 的 floor（不早於這場既有列 + 1ms）維持單調。
 *
 * 純函式、不得 import src/config.ts（回補腳本 dry-run 不設 DATABASE_URL 也要能用）。
 * live worker（capture-worker.ts）與回補腳本（另案）共用同一份。
 */

/** 早於此時間的值視為壞值（本系統 2026 年才上線，留寬一點）。 */
const MIN_PLAUSIBLE_MS = Date.UTC(2020, 0, 1);

const ISO_WITH_ZONE = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?)(Z|[+-]\d{2}:?\d{2})$/;

export interface SourceTimeRecord {
  timestamp?: unknown;
}

/**
 * 解析帶時區的 ISO 時間字串；`+0800` 這種無冒號偏移量自行補成 `+08:00`。
 * 沒有時區（`2026-10-17T01:27:22`）一律拒收——`Date.parse` 會當成本機時間，換台機器就差 8 小時。
 */
export function parseSourceTimestampMs(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const match = ISO_WITH_ZONE.exec(value.trim());
  if (!match) return null;
  const zone = match[2] === 'Z' || match[2].includes(':') ? match[2] : `${match[2].slice(0, 3)}:${match[2].slice(3)}`;
  const ms = Date.parse(`${match[1]}${zone}`);
  if (!Number.isFinite(ms) || ms < MIN_PLAUSIBLE_MS) return null;
  return ms;
}

function usable(ms: number | null, notAfterMs: number): ms is number {
  return ms !== null && ms <= notAfterMs;
}

/**
 * 窗口內所有完整行的頂層 `timestamp` 取最晚者（不晚於 notAfterMs）。
 * 取最晚而不是「最後一行」：attachment／isMeta 行帶的是產生時間，可比前面的行早最多 62 分鐘
 * （docs/auto-capture-v0.5/oq1-gate-report.json），最後一行不一定代表窗口內容的結束時間。
 * 窗口可能從行中間切開（超長單行）：解析失敗的行直接略過；巢狀欄位裡的 timestamp 不算。
 */
export function latestTranscriptTimestampMs(text: string, notAfterMs: number): number | null {
  let latest: number | null = null;
  for (const line of text.split('\n')) {
    if (!line.includes('"timestamp"')) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
    const ms = parseSourceTimestampMs((parsed as { timestamp?: unknown }).timestamp);
    if (usable(ms, notAfterMs) && (latest === null || ms > latest)) latest = ms;
  }
  return latest;
}

/** spool 記錄行裡最晚的有效 `timestamp`（Stop sentinel 沒有 timestamp，自然略過）。 */
export function latestSpoolTimestampMs(records: readonly SourceTimeRecord[], notAfterMs: number): number | null {
  let latest: number | null = null;
  for (const record of records) {
    const ms = parseSourceTimestampMs(record.timestamp);
    if (usable(ms, notAfterMs) && (latest === null || ms > latest)) latest = ms;
  }
  return latest;
}

/** 窗口內容時間的兩個來源；都可能是 null，優先序由 planWindowObservedAt 決定。 */
export interface WindowSourceTimes {
  /** 窗口對話內最晚的有效行時間（最準） */
  transcriptMs: number | null;
  /** 觸發窗口的 spool 記錄行時間（hook 寫入當下；是窗口結尾的上界，不是內容時間本身） */
  spoolMs: number | null;
}

export function resolveWindowSourceTimes(input: {
  transcript: string;
  records: readonly SourceTimeRecord[];
  processingMs: number;
}): WindowSourceTimes {
  return {
    transcriptMs: latestTranscriptTimestampMs(input.transcript, input.processingMs),
    spoolMs: latestSpoolTimestampMs(input.records, input.processingMs),
  };
}

export interface WindowObservedAtPlan {
  /** 第 i 筆觀察的 observed_at（毫秒）＝ base + offset + i */
  observedAtMs: number[];
  /** rollup metadata.capture.occurred_at 的新值（內容時間）；null＝這場還沒有內容時間（不寫） */
  occurredAtMs: number | null;
  /** base 取自哪一層：transcript／接在既有列後面／spool／processingTime */
  origin: 'transcript' | 'previous' | 'spool' | 'processing';
}

/**
 * 決定一個窗口的觀察時間。base 優先序：
 *   1. transcript 內容時間；
 *   2. 接在這場既有列後面 +1ms（窗口從超長單行中間切開、整窗沒有可解析的行時）；
 *   3. spool 記錄行時間（這場還沒有任何列時才用；它是窗口結尾的上界，排在 2 之後才不會把後面窗口往後推）；
 *   4. processingTime（即時抽取原本的行為）。
 * 規則（順序正確優先於日期正確）：
 * - 下限 floor＝max(rollup occurred_at, 這場既有 active 觀察的最大 observed_at) + 1ms。只看 occurred_at 不夠：
 *   舊版程式寫的觀察列（停在補帳日）與走 spool／processing 退路的窗口都不會寫 occurred_at。
 *   代價：混合場次（舊列在 12 月）的新窗口會跟著舊列留在 12 月，等回補腳本一起搬回去。
 * - 上限：最後一筆 base + offset + count - 1 不晚於 processingTime；與下限衝突時下限優先。
 * - 同窗多筆維持 offset + index 毫秒遞增（既有行為）。
 * - occurred_at＝這場目前看過的最晚 transcript 內容時間：只由 transcript 時間推進、只往後不往前，
 *   不受 floor／offset 影響；spool／processingTime／接在後面的退路都不寫（那些不是內容時間）。
 */
export function planWindowObservedAt(input: WindowSourceTimes & {
  previousOccurredMs: number | null;
  sessionMaxObservedMs: number | null;
  processingMs: number;
  offset: number;
  count: number;
}): WindowObservedAtPlan {
  // 既有時間一律當下限，不做「是不是壞值」的判斷（2026-12-10 使用者裁決）：任何拿時鐘去比的寫法，
  // 在兩台機器時鐘有差、或另一支程式在等 LLM 期間先提交時，都會把正常列誤判成壞值而撞時間或倒序。
  // 代價：時鐘錯亂寫進一筆未來時間時，那一場之後的列會跟著排在它後面（順序仍對、日期跟著錯）。
  const previousValid = input.previousOccurredMs;
  const sessionValid = input.sessionMaxObservedMs;
  const orderAfter =
    previousValid === null ? sessionValid : sessionValid === null ? previousValid : Math.max(previousValid, sessionValid);
  const floor = orderAfter === null ? null : orderAfter + 1;

  let origin: WindowObservedAtPlan['origin'];
  let base: number;
  if (input.transcriptMs !== null) {
    origin = 'transcript';
    base = input.transcriptMs;
  } else if (floor !== null) {
    origin = 'previous';
    // 第一筆直接落在下限上；offset 是同 tick 前幾窗的筆數，那些列已算進下限，不再疊一次。
    base = floor - input.offset;
  } else if (input.spoolMs !== null) {
    origin = 'spool';
    base = input.spoolMs;
  } else {
    origin = 'processing';
    base = input.processingMs;
  }
  const cap = input.processingMs - input.offset - Math.max(0, input.count - 1);
  if (base > cap) base = cap;
  // 下限套在第一筆（base + offset）上，不再額外疊 offset，避免為了保序多超過 processingTime。
  if (floor !== null && base + input.offset < floor) base = floor - input.offset;

  const observedAtMs: number[] = [];
  for (let index = 0; index < input.count; index += 1) {
    observedAtMs.push(base + input.offset + index);
  }

  const previous = input.previousOccurredMs;
  let occurredAtMs = previous;
  if (input.transcriptMs !== null) {
    occurredAtMs = previous === null ? input.transcriptMs : Math.max(previous, input.transcriptMs);
  }
  return { observedAtMs, occurredAtMs, origin };
}
