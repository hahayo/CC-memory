// tests/scripts/spool-segment-parity.test.ts
//
// bash `sanitize_segment`（hooks/capture-common.sh）與 TS `sanitizeSpoolSegment`（src/services/capture-spool.ts）
// 對同一份輸入必須產生逐字相同的 spool 目錄名；hook 寫、worker 讀，兩邊不一致就找不到檔。
// PATH 清空跑 bash：排除一般搜尋路徑上的外部指令（sanitize_segment 每次工具呼叫都會跑）；
// 寫死絕對路徑的呼叫這樣擋不住。比對範圍是兩端都收得到的 id（bash 變數放不了 U+0000）。

import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { sanitizeSpoolSegment } from '../../src/services/capture-spool.js';

const REPO_ROOT = resolve(__dirname, '..', '..');
const COMMON = join(REPO_ROOT, 'hooks', 'capture-common.sh');

const INPUTS = [
  'CC-memory',
  'AI_Copilot',
  '_u002f',
  '.x',
  '..x',
  'a b/c',
  '手機遠端控制',
  '中a',
  '😀',
  '😀x',
  'proj🚀',
  'projὨ0',
  '\u{1000}00',
  '\u{100000}',
  '\u{10000}',
  '\u{10FFFF}',
  '\u{4E2DA}',
  '',
  'a'.repeat(255),
  'a'.repeat(256),
  'a'.repeat(1000),
  '中'.repeat(42),
  '中'.repeat(43),
  '😀'.repeat(21),
  '😀'.repeat(22),
  `${'x'.repeat(233)}😀😀😀`,
  `${'中'.repeat(30)}甲08l66l80甲${'中'.repeat(30)}`,
  `${'中'.repeat(30)}甲151oo151甲${'中'.repeat(30)}`,
  `${'中'.repeat(29)}_u😀${'a'.repeat(40)}`,
  `${'回收'.repeat(40)}專案`,
];

function bashSanitize(value: string): string {
  const result = spawnSync(
    '/bin/bash',
    ['-c', 'source "$1"; sanitize_segment "$2"; printf %s "$REPLY"', '_', COMMON, value],
    { encoding: 'utf8', env: { LC_ALL: 'C.UTF-8', PATH: '' } }
  );
  expect(result.status, result.stderr).toBe(0);
  expect(result.stderr).toBe('');
  return result.stdout;
}

describe('spool segment encoding parity (bash sanitize_segment vs TS sanitizeSpoolSegment)', () => {
  it.each(INPUTS.map((input) => [JSON.stringify(input), input]))('%s encodes identically', (_label, input) => {
    expect(bashSanitize(input)).toBe(sanitizeSpoolSegment(input));
  });

  it('keeps the legacy colliding pairs apart on the bash side too', () => {
    expect(bashSanitize('proj🚀')).not.toBe(bashSanitize('projὨ0'));
    expect(bashSanitize('\u{1000}00')).not.toBe(bashSanitize('\u{100000}'));
    expect(bashSanitize('中a')).not.toBe(bashSanitize('\u{4E2DA}'));
  });
});
