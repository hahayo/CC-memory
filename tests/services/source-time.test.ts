// tests/services/source-time.test.ts
//
// 觀察記錄「發生時間」來源（2026-12-10）：補舊帳時 observed_at 不得變成抽取當天。
// 純函式測試，不需要 DB。

import { describe, expect, it } from 'vitest';
import {
  latestTranscriptTimestampMs,
  latestSpoolTimestampMs,
  parseSourceTimestampMs,
  planWindowObservedAt,
  resolveWindowSourceTimes,
} from '../../src/services/source-time.js';

const PROCESSING_MS = Date.parse('2026-12-04T08:00:00.000Z');
/** Stop sentinel：只有 transcript_path／hwm_offset，沒有 timestamp。 */
const STOP_SENTINEL: { timestamp?: unknown } = JSON.parse('{"transcript_path":"/t.jsonl","hwm_offset":10}');

function claudeLine(timestamp: string | undefined, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ type: 'assistant', ...(timestamp ? { timestamp } : {}), message: { content: 'x' }, ...extra });
}

function codexLine(timestamp: string): string {
  return JSON.stringify({ timestamp, type: 'response_item', payload: { type: 'message', content: [] } });
}

describe('parseSourceTimestampMs', () => {
  it('parses the hook spool format with a colon-less offset (+0800)', () => {
    expect(parseSourceTimestampMs('2026-10-17T01:27:22+0800')).toBe(Date.parse('2026-10-16T17:27:22.000Z'));
  });

  it('parses colon offsets, Z and fractional seconds', () => {
    expect(parseSourceTimestampMs('2026-10-17T01:27:22+08:00')).toBe(Date.parse('2026-10-16T17:27:22.000Z'));
    expect(parseSourceTimestampMs('2026-10-17T01:27:22.123Z')).toBe(Date.parse('2026-10-17T01:27:22.123Z'));
    expect(parseSourceTimestampMs('2026-10-17T01:27:22.5-0130')).toBe(Date.parse('2026-10-17T02:57:22.500Z'));
  });

  it('rejects zone-less strings (would otherwise be read as host-local time)', () => {
    expect(parseSourceTimestampMs('2026-10-17T01:27:22')).toBeNull();
  });

  it('rejects garbage, non-strings and implausible dates', () => {
    expect(parseSourceTimestampMs('garbage')).toBeNull();
    expect(parseSourceTimestampMs(1792171642000)).toBeNull();
    expect(parseSourceTimestampMs(null)).toBeNull();
    expect(parseSourceTimestampMs('2026-13-40T99:00:00Z')).toBeNull();
    expect(parseSourceTimestampMs('1999-01-01T00:00:00Z')).toBeNull();
  });
});

describe('latestTranscriptTimestampMs', () => {
  it('returns the latest valid top-level timestamp of a Claude Code window', () => {
    const text = [
      claudeLine('2026-10-17T01:00:00.000Z'),
      claudeLine('2026-10-17T01:05:00.000Z'),
      JSON.stringify({ type: 'ai-title', title: 'no timestamp' }),
      '',
    ].join('\n');
    expect(latestTranscriptTimestampMs(text, PROCESSING_MS)).toBe(Date.parse('2026-10-17T01:05:00.000Z'));
  });

  it('reads Codex rollout lines (timestamp is top-level too)', () => {
    const text = [codexLine('2026-08-31T15:39:46.848Z'), codexLine('2026-08-31T15:39:47.001Z')].join('\n');
    expect(latestTranscriptTimestampMs(text, PROCESSING_MS)).toBe(Date.parse('2026-08-31T15:39:47.001Z'));
  });

  it('ignores nested timestamps, partial lines and future times', () => {
    const text = [
      claudeLine('2026-10-17T01:00:00.000Z'),
      // nested only → not a line timestamp
      JSON.stringify({ type: 'user', toolUseResult: { timestamp: '2026-10-30T00:00:00.000Z' } }),
      // clock skew: later than processing time → skipped, keep scanning backwards
      claudeLine('2027-01-01T00:00:00.000Z'),
      // window cut mid-line
      '{"type":"assistant","timestamp":"2026-10-17T02:00:00.000Z","message":{"content":"tru',
    ].join('\n');
    expect(latestTranscriptTimestampMs(text, PROCESSING_MS)).toBe(Date.parse('2026-10-17T01:00:00.000Z'));
  });

  it('takes the latest time, not the last line (attachment lines can lag up to 62 min)', () => {
    const text = [
      claudeLine('2026-10-17T02:00:00.000Z'),
      JSON.stringify({ type: 'attachment', timestamp: '2026-10-17T01:00:00.000Z' }),
    ].join('\n');
    expect(latestTranscriptTimestampMs(text, PROCESSING_MS)).toBe(Date.parse('2026-10-17T02:00:00.000Z'));
  });

  it('returns null when nothing usable', () => {
    expect(latestTranscriptTimestampMs('', PROCESSING_MS)).toBeNull();
    expect(latestTranscriptTimestampMs('not json\n{"a":1}', PROCESSING_MS)).toBeNull();
  });
});

describe('latestSpoolTimestampMs', () => {
  it('takes the latest valid record time not after processing time', () => {
    expect(
      latestSpoolTimestampMs(
        [
          { timestamp: '2026-10-17T01:27:22+0800' },
          { timestamp: '2026-10-17T01:30:00+0800' },
          STOP_SENTINEL,
          { timestamp: '2099-01-01T00:00:00+0800' },
        ],
        PROCESSING_MS,
      ),
    ).toBe(Date.parse('2026-10-16T17:30:00.000Z'));
    expect(latestSpoolTimestampMs([STOP_SENTINEL], PROCESSING_MS)).toBeNull();
  });
});

describe('resolveWindowSourceTimes', () => {
  const records = [{ timestamp: '2026-10-17T09:00:00+0800' }];

  it('returns both the transcript and the spool time', () => {
    expect(
      resolveWindowSourceTimes({
        transcript: claudeLine('2026-10-17T00:10:00.000Z'),
        records,
        processingMs: PROCESSING_MS,
      }),
    ).toEqual({ transcriptMs: Date.parse('2026-10-17T00:10:00.000Z'), spoolMs: Date.parse('2026-10-17T01:00:00.000Z') });
  });

  it('a window cut mid-line or with only future lines has no transcript time', () => {
    expect(resolveWindowSourceTimes({ transcript: 'cut mid-line {"x', records: [], processingMs: PROCESSING_MS })).toEqual({
      transcriptMs: null,
      spoolMs: null,
    });
    expect(
      resolveWindowSourceTimes({ transcript: claudeLine('2027-05-01T00:00:00.000Z'), records: [], processingMs: PROCESSING_MS })
        .transcriptMs,
    ).toBeNull();
  });
});

describe('planWindowObservedAt', () => {
  const OCT = Date.parse('2026-10-17T01:00:00.000Z');
  const SPOOL = Date.parse('2026-10-17T05:00:00.000Z');
  const DEC5 = Date.parse('2026-12-05T00:00:00.000Z');
  const none = { transcriptMs: null, spoolMs: null };
  const base = { processingMs: PROCESSING_MS, offset: 0, previousOccurredMs: null, sessionMaxObservedMs: null };

  it('uses transcript time as base and keeps offset + index ms increments', () => {
    const plan = planWindowObservedAt({ ...base, transcriptMs: OCT, spoolMs: SPOOL, offset: 5, count: 3 });
    expect(plan.observedAtMs).toEqual([OCT + 5, OCT + 6, OCT + 7]);
    // occurred_at is the content time itself, not shifted by offset/index
    expect(plan.occurredAtMs).toBe(OCT);
    expect(plan.origin).toBe('transcript');
  });

  it('falls back to spool time when the session has nothing yet, without recording occurred_at', () => {
    const plan = planWindowObservedAt({ ...base, transcriptMs: null, spoolMs: SPOOL, count: 1 });
    expect(plan.observedAtMs).toEqual([SPOOL]);
    expect(plan.origin).toBe('spool');
    expect(plan.occurredAtMs).toBeNull();
  });

  it('prefers "after the existing rows" over the spool time (spool is only an upper bound)', () => {
    const plan = planWindowObservedAt({
      ...base,
      transcriptMs: null,
      spoolMs: SPOOL,
      previousOccurredMs: OCT,
      sessionMaxObservedMs: OCT + 7,
      count: 2,
    });
    expect(plan.observedAtMs).toEqual([OCT + 8, OCT + 9]);
    expect(plan.origin).toBe('previous');
    expect(plan.occurredAtMs).toBe(OCT); // not a content time → unchanged
  });

  it('falls back to processing time when nothing else exists (live behaviour unchanged)', () => {
    const plan = planWindowObservedAt({ ...base, ...none, count: 1 });
    expect(plan.observedAtMs).toEqual([PROCESSING_MS]);
    expect(plan.origin).toBe('processing');
    expect(plan.occurredAtMs).toBeNull();
  });

  it('never writes an observed_at later than processing time (cap applies to the last row, offset included)', () => {
    const plan = planWindowObservedAt({ ...base, transcriptMs: PROCESSING_MS, spoolMs: null, offset: 2, count: 3 });
    expect(plan.observedAtMs).toEqual([PROCESSING_MS - 2, PROCESSING_MS - 1, PROCESSING_MS]);
    const future = planWindowObservedAt({ ...base, transcriptMs: PROCESSING_MS + 60_000, spoolMs: null, count: 1 });
    expect(future.observedAtMs).toEqual([PROCESSING_MS]);
  });

  it('floors at max(occurred_at, session max observed_at) + 1ms — order wins over the cap', () => {
    const prev = OCT + 10_000;
    // transcript time earlier than what the session already has (timestamp regression)
    const plan = planWindowObservedAt({ ...base, transcriptMs: OCT, spoolMs: null, previousOccurredMs: prev, sessionMaxObservedMs: prev + 3, count: 2 });
    expect(plan.observedAtMs).toEqual([prev + 4, prev + 5]);
    expect(plan.occurredAtMs).toBe(prev); // never moves backwards
    const tight = planWindowObservedAt({ ...base, ...none, sessionMaxObservedMs: PROCESSING_MS, count: 1 });
    expect(tight.observedAtMs).toEqual([PROCESSING_MS + 1]);
  });

  it('mixed session after deploy: old-code rows in December keep new windows after them (fuzz4)', () => {
    const plan = planWindowObservedAt({
      ...base,
      transcriptMs: Date.UTC(2026, 9, 17, 1, 20),
      spoolMs: null,
      sessionMaxObservedMs: DEC5,
      processingMs: Date.UTC(2026, 11, 10),
      count: 1,
    });
    expect(plan.observedAtMs[0]).toBeGreaterThan(DEC5);
    expect(plan.occurredAtMs).toBe(Date.UTC(2026, 9, 17, 1, 20)); // content time recorded for the rollup
  });

  it('same tick at the cap boundary: occurred_at is kept and never goes backwards (verifier w1/w2/w2b)', () => {
    const P = PROCESSING_MS;
    const w1 = planWindowObservedAt({ ...base, transcriptMs: P, spoolMs: null, processingMs: P, count: 3 });
    expect(w1.observedAtMs.every((m) => m <= P)).toBe(true);
    expect(w1.occurredAtMs).toBe(P);
    const w1Max = Math.max(...w1.observedAtMs);
    const w2 = planWindowObservedAt({ ...base, ...none, previousOccurredMs: w1.occurredAtMs, sessionMaxObservedMs: w1Max, processingMs: P, offset: 3, count: 1 });
    expect(w2.occurredAtMs).toBe(P);
    expect(w2.observedAtMs).toEqual([w1Max + 1]); // 直接接在既有最大值後面，同 tick 的 offset 不再疊一次
    const w2b = planWindowObservedAt({ ...base, transcriptMs: P - 5, spoolMs: null, previousOccurredMs: w1.occurredAtMs, sessionMaxObservedMs: w1Max, processingMs: P, offset: 3, count: 1 });
    expect(w2b.occurredAtMs).toBe(P);
    expect(w2b.observedAtMs).toEqual([w1Max + 1]); // 內容時間早於下限時也剛好落在下限上
  });

  it.each([
    ['no content time (appended after existing rows)', null],
    ['content time earlier than the existing rows', OCT],
  ])('same tick, several windows with %s: rows stay consecutive, the gap does not grow', (_label, transcriptMs) => {
    const perWindow = 3;
    let sessionMax = DEC5;
    let previousOccurredMs: number | null = null;
    let offset = 0;
    const all: number[] = [];
    for (let window = 0; window < 6; window += 1) {
      const plan = planWindowObservedAt({
        transcriptMs, spoolMs: null, previousOccurredMs, sessionMaxObservedMs: sessionMax,
        processingMs: Date.UTC(2026, 11, 10), offset, count: perWindow,
      });
      all.push(...plan.observedAtMs);
      sessionMax = Math.max(...plan.observedAtMs);
      previousOccurredMs = plan.occurredAtMs;
      offset += perWindow; // capture-worker 在同一個 tick 內每窗累加筆數
    }
    expect(all).toEqual(Array.from({ length: 6 * perWindow }, (_unused, index) => DEC5 + 1 + index));
  });

  it('a window without any time between two dated windows stays between them (across ticks, offset reset)', () => {
    const first = planWindowObservedAt({ ...base, transcriptMs: OCT, spoolMs: null, count: 2 });
    const middle = planWindowObservedAt({
      ...base,
      transcriptMs: null,
      spoolMs: SPOOL,
      previousOccurredMs: first.occurredAtMs,
      sessionMaxObservedMs: Math.max(...first.observedAtMs),
      count: 2,
    });
    const third = planWindowObservedAt({
      ...base,
      transcriptMs: OCT + 3_600_000,
      spoolMs: null,
      previousOccurredMs: middle.occurredAtMs,
      sessionMaxObservedMs: Math.max(...middle.observedAtMs),
      count: 1,
    });
    const all = [...first.observedAtMs, ...middle.observedAtMs, ...third.observedAtMs];
    expect([...all].sort((a, b) => a - b)).toEqual(all);
    expect(new Set(all).size).toBe(all.length);
    expect(middle.observedAtMs).toEqual([OCT + 2, OCT + 3]);
    expect(third.observedAtMs[0]).toBe(OCT + 3_600_000);
    expect(third.occurredAtMs).toBe(OCT + 3_600_000);
  });

  it('existing times are always the floor, even when later than processing time (no bad-value judgement)', () => {
    const later = PROCESSING_MS + 5 * 60_000;
    const byOccurred = planWindowObservedAt({ ...base, transcriptMs: OCT, spoolMs: null, previousOccurredMs: later, count: 1 });
    expect(byOccurred.observedAtMs).toEqual([later + 1]);
    expect(byOccurred.occurredAtMs).toBe(later);
    const byRow = planWindowObservedAt({ ...base, transcriptMs: OCT, spoolMs: null, sessionMaxObservedMs: later, count: 2 });
    expect(byRow.observedAtMs).toEqual([later + 1, later + 2]);
    expect(byRow.occurredAtMs).toBe(OCT);
  });

  it('observation-less windows: transcript time advances occurred_at, no time keeps it', () => {
    expect(planWindowObservedAt({ ...base, ...none, previousOccurredMs: OCT, count: 0 }).occurredAtMs).toBe(OCT);
    expect(planWindowObservedAt({ ...base, transcriptMs: OCT + 500, spoolMs: null, previousOccurredMs: OCT, count: 0 }).occurredAtMs).toBe(OCT + 500);
  });
});

describe('planWindowObservedAt — slower writer after another writer committed', () => {
  const sampled = Date.parse('2026-12-10T12:00:00.000Z'); // A 在呼叫 LLM 前取的 processingTime
  const transcriptMs = Date.parse('2026-12-10T11:59:50.000Z');

  // B 在 A 等 LLM 的期間提交；不論 B 的列比 A 的取樣晚多少、兩台機器時鐘差多少，A 都排在後面
  it.each([
    ['1 ms later', 1],
    ['exactly 60 s later', 60_000],
    ['61 s later', 61_000],
    ['3.5 min later (database clock ahead)', 210_000],
  ])('floors on a row committed %s than the sampled processing time', (_label, deltaMs) => {
    const otherLast = sampled + deltaMs;
    const first = planWindowObservedAt({
      transcriptMs, spoolMs: null, previousOccurredMs: null, sessionMaxObservedMs: otherLast, processingMs: sampled, offset: 0, count: 2,
    });
    expect(first.observedAtMs).toEqual([otherLast + 1, otherLast + 2]);
    // A 的下一窗沿用同一個取樣時間：下限是 A 自己剛寫的最後一筆，不會再配出同一個時間
    const next = planWindowObservedAt({
      transcriptMs, spoolMs: null, previousOccurredMs: first.occurredAtMs, sessionMaxObservedMs: otherLast + 2, processingMs: sampled, offset: 1, count: 1,
    });
    expect(next.observedAtMs[0]).toBeGreaterThan(otherLast + 2);
  });

  it('floors on a rollup occurred_at written by the other writer after sampling (window without observations)', () => {
    const otherOccurred = sampled + 30_000;
    const plan = planWindowObservedAt({
      transcriptMs: null, spoolMs: null, previousOccurredMs: otherOccurred, sessionMaxObservedMs: null, processingMs: sampled, offset: 0, count: 1,
    });
    expect(plan.observedAtMs).toEqual([otherOccurred + 1]);
    expect(plan.occurredAtMs).toBe(otherOccurred);
  });
});
