// tests/services/capture-spool.test.ts
//
// CC-memory v0.5 M2a RED — local hook spool append behavior.
// Hook path must stay local-only, O(1), and non-blocking on write failures.

import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

// Pinned so a changed hash (which would move existing long-name spool dirs) fails loudly.
const FINGERPRINT_A256 = '6c44e2c571fb6e95';
import {
  DEFAULT_CAPTURE_SKIP_TOOLS,
  appendCaptureEvent,
  appendStopSentinel,
  loadCaptureSkipTools,
  shouldSkipCaptureTool,
  type CaptureSpoolAppendResult,
  type CaptureSpoolOptions,
  type CaptureStopSentinel,
  type CaptureThinEvent,
  decodeSpoolSegment,
  sanitizeSpoolSegment,
} from '../../src/services/capture-spool.js';

const TIMESTAMP = '2026-07-06T00:00:00.000Z';
const tmpRoots: string[] = [];

afterEach(() => {
  for (const root of tmpRoots.splice(0)) {
    chmodSync(root, 0o700);
    rmSync(root, { recursive: true, force: true });
  }
});

function makeTmpRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'cc-memory-spool-test-'));
  tmpRoots.push(root);
  return root;
}

function spoolOptions(spoolDir: string): CaptureSpoolOptions {
  return {
    env: {
      CC_MEMORY_SPOOL_DIR: spoolDir,
    },
  };
}

function thinEvent(overrides: Partial<CaptureThinEvent> = {}): CaptureThinEvent {
  return {
    session_id: 'session-1',
    project_id: 'project-alpha',
    tool_name: 'Bash',
    timestamp: TIMESTAMP,
    transcript_path: '/tmp/claude-session.jsonl',
    transcript_offset: 128,
    ...overrides,
  };
}

async function settleAppend(
  promise: Promise<CaptureSpoolAppendResult>
): Promise<CaptureSpoolAppendResult | Error> {
  try {
    return await promise;
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  }
}

function expectedSpoolFile(root: string, projectId = 'project-alpha', sessionId = 'session-1'): string {
  return join(root, projectId, `${sessionId}.jsonl`);
}

function readJsonl(path: string): Array<Record<string, unknown>> {
  const raw = readFileSync(path, 'utf8');
  const lines = raw.split('\n').filter((line) => line.length > 0);
  return lines.map((line) => JSON.parse(line) as Record<string, unknown>);
}

function modeOf(path: string): number {
  return statSync(path).mode & 0o777;
}

function expectInsideRoot(path: string, root: string): void {
  const rel = relative(root, path);
  expect(rel.startsWith('..')).toBe(false);
  expect(isAbsolute(rel)).toBe(false);
}

describe('capture-spool append', () => {
  it('keeps every JSONL line parseable across 100 concurrent appends', async () => {
    const root = join(makeTmpRoot(), 'spool');
    const results = await Promise.all(
      Array.from({ length: 100 }, (_, i) =>
        settleAppend(
          appendCaptureEvent(
            thinEvent({
              timestamp: new Date(Date.parse(TIMESTAMP) + i).toISOString(),
              transcript_offset: i,
            }),
            spoolOptions(root)
          )
        )
      )
    );

    expect(results).toEqual(
      Array.from({ length: 100 }, () => expect.objectContaining({ success: true }))
    );

    const spoolFile = expectedSpoolFile(root);
    expect(existsSync(spoolFile), spoolFile).toBe(true);
    if (!existsSync(spoolFile)) return;

    const lines = readFileSync(spoolFile, 'utf8').split('\n').filter((line) => line.length > 0);
    expect(lines).toHaveLength(100);
    for (const line of lines) {
      expect(() => JSON.parse(line)).not.toThrow();
    }
  });

  it('creates spool directories with 0700 and new spool files with 0600', async () => {
    const root = join(makeTmpRoot(), 'spool');
    const result = await settleAppend(appendCaptureEvent(thinEvent(), spoolOptions(root)));

    expect(result).toMatchObject({ success: true });

    const projectDir = join(root, 'project-alpha');
    const spoolFile = expectedSpoolFile(root);
    expect(existsSync(root), root).toBe(true);
    expect(existsSync(projectDir), projectDir).toBe(true);
    expect(existsSync(spoolFile), spoolFile).toBe(true);
    if (!existsSync(root) || !existsSync(projectDir) || !existsSync(spoolFile)) return;

    expect(modeOf(root)).toBe(0o700);
    expect(modeOf(projectDir)).toBe(0o700);
    expect(modeOf(spoolFile)).toBe(0o600);
  });

  it('encodes segments reversibly so distinct ids never share a spool directory', () => {
    expect(sanitizeSpoolSegment('手機遠端控制')).toBe('_u624b_u6a5f_u9060_u7aef_u63a7_u5236');
    expect(sanitizeSpoolSegment('a b/😀')).toBe('a_u0020b_u002f_ud83d_ude00');
    expect(sanitizeSpoolSegment('project-alpha')).toBe('project-alpha');
    expect(sanitizeSpoolSegment('AI_Copilot')).toBe('AI_Copilot');
    // Codex round-2 反例：`/` 與字面 `_u002f`、`.x`／`..x`／`_x`、前後空白
    expect(sanitizeSpoolSegment('/')).toBe('_u002f');
    expect(sanitizeSpoolSegment('_u002f')).toBe('_u005fu002f');
    expect(sanitizeSpoolSegment('.x')).toBe('_u002ex');
    expect(sanitizeSpoolSegment('..x')).toBe('_u002e.x');
    expect(sanitizeSpoolSegment('_x')).toBe('_x');
    expect(sanitizeSpoolSegment(' a ')).toBe('_u0020a_u0020');
    expect(sanitizeSpoolSegment('..')).toBe('_u002e.');
    expect(sanitizeSpoolSegment('')).toBe('unknown');
    const inputs = [
      '/', '_u002f', '.x', '..x', '_x', ' a ', 'a', '..', '甲乙', '丙丁', 'x\\u002fy', '_u', '__u',
      // 舊編碼（不定長 `_u` 碼位）會撞名的三組
      'proj🚀', 'projὨ0',
      '\u{1000}00', '\u{100000}',
      '中a', '\u{4E2DA}',
    ];
    expect(new Set(inputs.map(sanitizeSpoolSegment)).size).toBe(inputs.length);
  });

  it('sanitizes project and session ids before resolving a path under the spool root', async () => {
    const temp = makeTmpRoot();
    const root = join(temp, 'spool');
    const attempts: CaptureThinEvent[] = [
      thinEvent({ project_id: '../outside-project', session_id: 'session-1' }),
      thinEvent({ project_id: 'project/with/slash', session_id: 'session-2' }),
      thinEvent({ project_id: '', session_id: 'session-3' }),
      thinEvent({ project_id: 'project-alpha', session_id: '../outside-session' }),
      thinEvent({ project_id: 'project-alpha', session_id: '' }),
    ];

    const results = await Promise.all(
      attempts.map((event) => settleAppend(appendCaptureEvent(event, spoolOptions(root))))
    );

    expect(results).toEqual(
      Array.from({ length: attempts.length }, () =>
        expect.objectContaining({ success: true, path: expect.any(String) })
      )
    );

    for (const result of results) {
      if (result instanceof Error || typeof result.path !== 'string') continue;
      expectInsideRoot(result.path, root);
      expect(result.path.endsWith('.jsonl')).toBe(true);
    }
    expect(existsSync(join(dirname(root), 'outside-project'))).toBe(false);
    expect(existsSync(join(root, 'project-alpha', '..', 'outside-session.jsonl'))).toBe(false);
  });

  it('swallows underlying write errors and still returns success to the hook caller', async () => {
    const temp = makeTmpRoot();
    const blockedRoot = join(temp, 'spool-root-is-a-file');
    writeFileSync(blockedRoot, 'not a directory');

    const result = await settleAppend(appendCaptureEvent(thinEvent(), spoolOptions(blockedRoot)));

    expect(result).not.toBeInstanceOf(Error);
    expect(result).toMatchObject({ success: true });
  });

  it('treats CC_MEMORY_SKIP_TOOLS as a full override of the default skip list', () => {
    let defaultSkip: ReadonlySet<string> | undefined;
    expect(() => {
      defaultSkip = loadCaptureSkipTools({});
    }).not.toThrow();
    expect([...(defaultSkip ?? [])]).toEqual(DEFAULT_CAPTURE_SKIP_TOOLS);

    let bashOnly: ReadonlySet<string> | undefined;
    expect(() => {
      bashOnly = loadCaptureSkipTools({ CC_MEMORY_SKIP_TOOLS: 'Bash' });
    }).not.toThrow();
    expect([...(bashOnly ?? [])]).toEqual(['Bash']);

    let bashSkipped: boolean | undefined;
    let todoWriteSkipped: boolean | undefined;
    expect(() => {
      bashSkipped = shouldSkipCaptureTool('Bash', { CC_MEMORY_SKIP_TOOLS: 'Bash' });
      todoWriteSkipped = shouldSkipCaptureTool('TodoWrite', { CC_MEMORY_SKIP_TOOLS: 'Bash' });
    }).not.toThrow();
    expect(bashSkipped).toBe(true);
    expect(todoWriteSkipped).toBe(false);

    let emptyOverride: ReadonlySet<string> | undefined;
    let defaultToolSkipped: boolean | undefined;
    expect(() => {
      emptyOverride = loadCaptureSkipTools({ CC_MEMORY_SKIP_TOOLS: '' });
      defaultToolSkipped = shouldSkipCaptureTool('TodoWrite', { CC_MEMORY_SKIP_TOOLS: '' });
    }).not.toThrow();
    expect([...(emptyOverride ?? [])]).toEqual([]);
    expect(defaultToolSkipped).toBe(false);
  });

  it('writes only the thin PostToolUse event fields, never tool_input or tool_response bodies', async () => {
    const root = join(makeTmpRoot(), 'spool');
    const eventWithBodies = {
      ...thinEvent(),
      tool_input: { command: 'cat secret.txt' },
      tool_response: { stdout: 'secret response body' },
    };

    const result = await settleAppend(appendCaptureEvent(eventWithBodies, spoolOptions(root)));

    expect(result).toMatchObject({ success: true });

    const spoolFile = expectedSpoolFile(root);
    expect(existsSync(spoolFile), spoolFile).toBe(true);
    if (!existsSync(spoolFile)) return;

    const [line] = readJsonl(spoolFile);
    expect(Object.keys(line).sort()).toEqual(
      [
        'project_id',
        'session_id',
        'timestamp',
        'tool_name',
        'transcript_offset',
        'transcript_path',
      ].sort()
    );
    expect(line).toEqual(thinEvent());
    expect(line).not.toHaveProperty('tool_input');
    expect(line).not.toHaveProperty('tool_response');
  });

  it('writes Stop sentinel lines as transcript_path plus hwm_offset only', async () => {
    const root = join(makeTmpRoot(), 'spool');
    const sentinel: CaptureStopSentinel = {
      project_id: 'project-alpha',
      session_id: 'session-1',
      timestamp: TIMESTAMP,
      transcript_path: '/tmp/claude-session.jsonl',
      hwm_offset: 8192,
    };

    const result = await settleAppend(appendStopSentinel(sentinel, spoolOptions(root)));

    expect(result).toMatchObject({ success: true });

    const spoolFile = expectedSpoolFile(root);
    expect(existsSync(spoolFile), spoolFile).toBe(true);
    if (!existsSync(spoolFile)) return;

    const [line] = readJsonl(spoolFile);
    expect(line).toEqual({
      transcript_path: '/tmp/claude-session.jsonl',
      hwm_offset: 8192,
    });
  });
});

describe('decodeSpoolSegment (fixed 4-hex UTF-16 code units, inverse of sanitizeSpoolSegment)', () => {
  it('round-trips ASCII, CJK, literal _u, leading dot, spaces (all BMP)', () => {
    for (const id of ['CC-memory', '手機遠端控制', '回收辨識_u測試', '.claude', 'a b/c', '_plain', '__', '_14_raw']) {
      expect(decodeSpoolSegment(sanitizeSpoolSegment(id))).toBe(id);
    }
  });

  it('round-trips astral code points via surrogate pairs', () => {
    for (const id of ['😀', '😀x', 'proj🚀', '\u{10FFFF}', '\u{10000}', 'CC記憶😀-a b🚀_u', '中a', '\u{4E2DA}', '\u{1000}00', '\u{100000}']) {
      expect(decodeSpoolSegment(sanitizeSpoolSegment(id))).toBe(id);
    }
  });

  it('encodes astral code points as two fixed-width surrogate escapes, BMP unchanged', () => {
    expect(sanitizeSpoolSegment('😀')).toBe('_ud83d_ude00');
    expect(sanitizeSpoolSegment('\u{10000}')).toBe('_ud800_udc00');
    expect(sanitizeSpoolSegment('\u{10FFFF}')).toBe('_udbff_udfff');
    expect(sanitizeSpoolSegment('中a')).toBe('_u4e2da');
    expect(sanitizeSpoolSegment('\u{4E2DA}')).toBe('_ud8f8_udeda');
    expect(sanitizeSpoolSegment('\u{1000}00')).toBe('_u100000');
    expect(sanitizeSpoolSegment('\u{100000}')).toBe('_udbc0_udc00');
    expect(sanitizeSpoolSegment('proj🚀')).not.toBe(sanitizeSpoolSegment('projὨ0'));
  });

  it('decodes legacy variable-width astral names as 4 hex digits plus trailing text', () => {
    expect(decodeSpoolSegment('_u1f600')).toBe('\u1f600');
    expect(decodeSpoolSegment('_u4e2da')).toBe('中a');
  });

  it('leaves unknown and plain segments untouched; a lone surrogate escape decodes to that code unit', () => {
    expect(decodeSpoolSegment('unknown')).toBe('unknown');
    expect(decodeSpoolSegment('CC-memory')).toBe('CC-memory');
    expect(decodeSpoolSegment('__')).toBe('__');
    expect(decodeSpoolSegment('_ud800')).toBe('\ud800');
  });
});

describe('sanitizeSpoolSegment length cap (long names shortened, never fail mkdir)', () => {
  const MAX = 255;
  const TAIL = /_uz[0-9a-f]{16}$/;

  it('leaves every name whose encoded form fits in 255 characters unchanged (names that worked before keep their dir)', () => {
    expect(sanitizeSpoolSegment('a'.repeat(MAX))).toBe('a'.repeat(MAX));
    expect(sanitizeSpoolSegment('中'.repeat(42))).toBe('_u4e2d'.repeat(42));
    expect(sanitizeSpoolSegment('😀'.repeat(21))).toBe('_ud83d_ude00'.repeat(21));
  });

  it('caps long encoded names at 255 characters with a _uz + 16-hex fingerprint', () => {
    for (const id of ['a'.repeat(MAX + 1), 'a'.repeat(1000), '中'.repeat(43), '😀'.repeat(22), '😀'.repeat(200)]) {
      const out = sanitizeSpoolSegment(id);
      expect(out.length, id).toBeLessThanOrEqual(MAX);
      expect(out, id).toMatch(TAIL);
    }
  });

  it('cuts only at character boundaries, never inside a _uXXXX escape', () => {
    expect(sanitizeSpoolSegment('中'.repeat(43))).toMatch(/^(_u4e2d){39}_uz[0-9a-f]{16}$/);
    expect(sanitizeSpoolSegment('😀'.repeat(22))).toMatch(/^(_ud83d_ude00){19}_uz[0-9a-f]{16}$/);
    expect(sanitizeSpoolSegment('a'.repeat(1000))).toMatch(/^a{236}_uz[0-9a-f]{16}$/);
  });

  it('keeps long names that share a prefix apart', () => {
    const base = 'x'.repeat(300);
    const inputs = [base, `${base}a`, `${base}b`, `a${base}`.slice(0, 300), `${'中'.repeat(50)}甲`, `${'中'.repeat(50)}乙`];
    expect(new Set(inputs.map(sanitizeSpoolSegment)).size).toBe(inputs.length);
  });

  it('keeps mirror-image long names apart (forward and reverse fingerprints must not coincide)', () => {
    // Codex 第 3 輪反例：正反兩段指紋同起始值時，左右對稱的名稱兩段相同，只剩 32 位保護。
    const mirror = (mid: string): string => `${'中'.repeat(30)}甲${mid}甲${'中'.repeat(30)}`;
    const a = sanitizeSpoolSegment(mirror('08l66l80'));
    const b = sanitizeSpoolSegment(mirror('151oo151'));
    expect(a).not.toBe(b);
    const fingerprint = a.slice(-16);
    expect(fingerprint.slice(0, 8)).not.toBe(fingerprint.slice(8));
  });

  it('never produces _uz for names that fit, so capped and uncapped names cannot collide', () => {
    for (const id of ['_uz', 'a_uz0000000000000000', '_u', 'uz']) {
      expect(sanitizeSpoolSegment(id)).not.toMatch(/_uz/);
    }
  });

  it('keeps the fingerprint stable across versions (spool dirs must not move)', () => {
    expect(sanitizeSpoolSegment('a'.repeat(256))).toBe(`${'a'.repeat(236)}_uz${FINGERPRINT_A256}`);
  });

  it('decodes the kept prefix and leaves the fingerprint as literal text', () => {
    const decoded = decodeSpoolSegment(sanitizeSpoolSegment('中'.repeat(43)));
    expect(decoded).toMatch(/^中{39}_uz[0-9a-f]{16}$/);
  });
});
