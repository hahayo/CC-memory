// tests/services/memory-occurred-at.test.ts
//
// rollup 的發生時間：metadata.capture.occurred_at 優先，缺漏／壞值退回 created_at。純函式，不需要 DB。

import { describe, expect, it } from 'vitest';
import { memoryOccurredAt } from '../../src/services/memories.js';

const CREATED = new Date('2026-12-04T08:00:00.000Z');

describe('memoryOccurredAt', () => {
  it('prefers metadata.capture.occurred_at', () => {
    expect(
      memoryOccurredAt({ createdAt: CREATED, metadata: { capture: { occurred_at: '2026-10-17T01:05:00.000Z' } } }).toISOString(),
    ).toBe('2026-10-17T01:05:00.000Z');
  });

  it('falls back to created_at when the field is missing', () => {
    expect(memoryOccurredAt({ createdAt: CREATED, metadata: { capture: { session_id: 's' } } })).toEqual(CREATED);
    expect(memoryOccurredAt({ createdAt: CREATED, metadata: null })).toEqual(CREATED);
  });

  it('falls back to created_at when the field is malformed', () => {
    for (const bad of ['garbage', '2026-10-17T01:05:00', 12345, '', null, { a: 1 }]) {
      expect(memoryOccurredAt({ createdAt: CREATED, metadata: { capture: { occurred_at: bad } } })).toEqual(CREATED);
    }
    expect(memoryOccurredAt({ createdAt: CREATED, metadata: { capture: 'not-an-object' } })).toEqual(CREATED);
  });

  it('accepts a string created_at', () => {
    expect(
      memoryOccurredAt({ createdAt: '2026-12-04T08:00:00.000Z' as unknown as Date, metadata: {} }).toISOString(),
    ).toBe('2026-12-04T08:00:00.000Z');
  });
});
