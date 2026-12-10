import { chmodSync, openSync, closeSync, mkdtempSync, mkdirSync, readFileSync, existsSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';

const script = resolve('hooks/session-close.sh');
const PATH = `${dirname(process.execPath)}:/usr/bin:/bin`;
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

interface Case { project?: string; sessionId?: string; transcriptName?: string; writeTranscript?: boolean; env?: Record<string, string> }

function setup({ project = 'demo', sessionId = 'sess-1', transcriptName, writeTranscript = true }: Case = {}) {
  const root = mkdtempSync(join(tmpdir(), 'close-test-')); roots.push(root);
  const cwd = join(root, 'project'); mkdirSync(cwd);
  writeFileSync(join(cwd, 'CLAUDE.md'), `<!-- cc-memory: project="${project}" -->`);
  mkdirSync(join(cwd, '.git')); writeFileSync(join(cwd, '.git/HEAD'), 'ref: refs/heads/main');
  const transcript = join(root, transcriptName ?? `${sessionId}.jsonl`);
  if (writeTranscript) writeFileSync(transcript, 'hello\n');
  return { root, cwd, transcript, spoolRoot: join(root, 'spool'), sessionId };
}

function run(root: string, payload: unknown, env: Record<string, string>): SpawnSyncReturns<string> {
  const file = join(root, 'payload.json'); writeFileSync(file, JSON.stringify(payload));
  const fd = openSync(file, 'r');
  try {
    return spawnSync('bash', [script], { encoding: 'utf8', timeout: 5000, stdio: [fd, 'pipe', 'pipe'],
      env: { PATH, HOME: root, CC_MEMORY_CAPTURE_CHILD: '', CC_MEMORY_SPOOL_DIR: join(root, 'spool'), ...env } });
  } finally { closeSync(fd); }
}

function receipt(result: SpawnSyncReturns<string>): Record<string, unknown> {
  expect(result.status).toBe(0);
  expect(result.stderr).toBe('');
  expect(result.stdout.endsWith('\n')).toBe(true);
  const lines = result.stdout.slice(0, -1).split('\n');
  expect(lines).toHaveLength(1);
  return JSON.parse(lines[0]) as Record<string, unknown>;
}

function closeCase(c: Case = {}) {
  const s = setup(c);
  const payload = { cwd: s.cwd, session_id: s.sessionId, transcript_path: s.transcript };
  return { ...s, payload, go: (env = c.env ?? { CLAUDE_CODE_SESSION_ID: s.sessionId }) => run(s.root, payload, env) };
}

describe('local session close command', () => {
  it.each([
    ['claude', 'claude-session', (id: string) => `${id}.jsonl`, (id: string) => ({ CLAUDE_CODE_SESSION_ID: id })],
    ['codex', 'codex-session', (id: string) => `rollout-2026-12-05T10-00-00-${id}.jsonl`, (id: string) => ({ CODEX_THREAD_ID: id })],
  ])('records close and transcript boundary for %s without DB or LLM', (_client, sessionId, name, env) => {
    const c = closeCase({ sessionId, transcriptName: name(sessionId) });
    expect(receipt(c.go(env(sessionId)))).toEqual({ written: true, project_id: 'demo', session_id: sessionId });
    const spool = join(c.spoolRoot, 'demo', `${sessionId}.jsonl`);
    expect(existsSync(`${spool}.close`)).toBe(true);
    expect(JSON.parse(readFileSync(spool, 'utf8')).hwm_offset).toBe(6);
    expect(JSON.parse(readFileSync(`${spool}.finalize.json`, 'utf8'))).toEqual({ projectId: 'demo', sessionId });
  });

  it('always exits zero for invalid input and capture children', () => {
    for (const [child, reason] of [['', 'invalid-payload'], ['1', 'capture-child']]) {
      const fd = openSync('/dev/null', 'r');
      const result = spawnSync('bash', [script], { encoding: 'utf8', stdio: [fd, 'pipe', 'pipe'], timeout: 5000, env: { PATH, CC_MEMORY_CAPTURE_CHILD: child } });
      closeSync(fd);
      expect(receipt(result)).toEqual({ written: false, reason });
    }
  });

  it.each([
    ['no-session-env', {}],
    ['session-mismatch', { CLAUDE_CODE_SESSION_ID: 'another-session' }],
  ])('refuses with %s when the caller session is not the payload session', (reason, env) => {
    const c = closeCase();
    expect(receipt(c.go(env))).toEqual({ written: false, reason });
    expect(existsSync(c.spoolRoot)).toBe(false);
  });

  it('accepts a Codex session id from CODEX_SESSION_ID', () => {
    const c = closeCase({ transcriptName: 'rollout-x-sess-1.jsonl' });
    expect(receipt(c.go({ CODEX_SESSION_ID: 'sess-1' })).written).toBe(true);
  });

  it('refuses a transcript whose file name does not carry the session id', () => {
    const c = closeCase({ transcriptName: 'other-session.jsonl' });
    expect(receipt(c.go())).toEqual({ written: false, reason: 'transcript-mismatch' });
    expect(existsSync(c.spoolRoot)).toBe(false);
  });

  it('refuses a missing transcript', () => {
    const c = closeCase({ writeTranscript: false });
    expect(receipt(c.go())).toEqual({ written: false, reason: 'transcript-missing' });
    expect(existsSync(c.spoolRoot)).toBe(false);
  });

  it('refuses a cwd outside the projects this session was captured in', () => {
    const c = closeCase();
    mkdirSync(join(c.spoolRoot, 'other'), { recursive: true });
    writeFileSync(join(c.spoolRoot, 'other', 'sess-1.jsonl'), '{}\n');
    mkdirSync(join(c.spoolRoot, 'third'));
    writeFileSync(join(c.spoolRoot, 'third', 'unrelated-session.jsonl'), '{}\n');
    expect(receipt(c.go())).toEqual({ written: false, reason: 'project-mismatch', expected_projects: ['other'] });
    expect(existsSync(join(c.spoolRoot, 'demo'))).toBe(false);
  });

  it('ignores symlinked project dirs when listing captured projects', () => {
    const c = closeCase();
    const outside = join(c.root, 'outside'); mkdirSync(outside);
    writeFileSync(join(outside, 'sess-1.jsonl'), '{}\n');
    mkdirSync(c.spoolRoot); symlinkSync(outside, join(c.spoolRoot, 'linked'));
    expect(receipt(c.go()).written).toBe(true);
  });

  it('appends to the existing spool when the cwd project is one of the captured projects', () => {
    const c = closeCase();
    for (const project of ['demo', 'other']) {
      mkdirSync(join(c.spoolRoot, project), { recursive: true });
      writeFileSync(join(c.spoolRoot, project, 'sess-1.jsonl'), '{"old":true}\n');
    }
    expect(receipt(c.go())).toEqual({ written: true, project_id: 'demo', session_id: 'sess-1' });
    const lines = readFileSync(join(c.spoolRoot, 'demo', 'sess-1.jsonl'), 'utf8').trim().split('\n');
    expect(JSON.parse(lines[0])).toEqual({ old: true });
    expect(JSON.parse(lines[1]).hwm_offset).toBe(6);
    expect(readFileSync(join(c.spoolRoot, 'other', 'sess-1.jsonl'), 'utf8')).toBe('{"old":true}\n');
  });

  it('refuses when neither a spool dir nor HOME is set', () => {
    const c = closeCase();
    expect(receipt(c.go({ CLAUDE_CODE_SESSION_ID: 'sess-1', HOME: '', CC_MEMORY_SPOOL_DIR: '' }))).toEqual({ written: false, reason: 'no-spool-root' });
    expect(existsSync(c.spoolRoot)).toBe(false);
  });

  it('refuses a symlinked spool root', () => {
    const c = closeCase();
    const target = join(c.root, 'elsewhere'); mkdirSync(target);
    symlinkSync(target, c.spoolRoot);
    expect(receipt(c.go())).toEqual({ written: false, reason: 'symlink' });
    expect(existsSync(join(target, 'demo'))).toBe(false);
  });

  it('refuses a symlinked spool root given with a trailing slash', () => {
    const c = closeCase();
    const target = join(c.root, 'elsewhere'); mkdirSync(target);
    symlinkSync(target, c.spoolRoot);
    expect(receipt(c.go({ CLAUDE_CODE_SESSION_ID: 'sess-1', CC_MEMORY_SPOOL_DIR: `${c.spoolRoot}/` }))).toEqual({ written: false, reason: 'symlink' });
    expect(existsSync(join(target, 'demo'))).toBe(false);
  });

  it('refuses when the runtime exposes two different session ids', () => {
    // e.g. Codex started from inside a Claude Code shell inherits the outer CLAUDE_CODE_SESSION_ID.
    const c = closeCase();
    expect(receipt(c.go({ CLAUDE_CODE_SESSION_ID: 'sess-1', CODEX_THREAD_ID: 'inner' }))).toEqual({ written: false, reason: 'session-env-conflict' });
    expect(existsSync(c.spoolRoot)).toBe(false);
  });

  it('accepts Codex exposing the same id under both of its variables', () => {
    const c = closeCase();
    expect(receipt(c.go({ CODEX_THREAD_ID: 'sess-1', CODEX_SESSION_ID: 'sess-1' }))).toEqual({ written: true, project_id: 'demo', session_id: 'sess-1' });
  });

  it('refuses a transcript that is a symlink to another conversation', () => {
    const c = closeCase({ writeTranscript: false });
    const other = join(c.root, 'other-conversation.jsonl'); writeFileSync(other, 'someone else\n');
    symlinkSync(other, c.transcript);
    expect(receipt(c.go())).toEqual({ written: false, reason: 'transcript-mismatch' });
    expect(existsSync(c.spoolRoot)).toBe(false);
  });

  it.skipIf(process.getuid?.() === 0)('refuses when the spool root exists but cannot be listed', () => {
    const c = closeCase();
    mkdirSync(join(c.spoolRoot, 'other'), { recursive: true });
    writeFileSync(join(c.spoolRoot, 'other', 'sess-1.jsonl'), '{"old":true}\n');
    chmodSync(c.spoolRoot, 0o300);
    try {
      expect(receipt(c.go())).toEqual({ written: false, reason: 'spool-unreadable' });
      expect(existsSync(join(c.spoolRoot, 'demo'))).toBe(false);
    } finally { chmodSync(c.spoolRoot, 0o700); }
  });

  it('refuses with a receipt, and sources nothing from the cwd, when started by bare file name', () => {
    const c = closeCase();
    const file = join(c.root, 'payload.json'); writeFileSync(file, JSON.stringify(c.payload));
    const fd = openSync(file, 'r');
    try {
      const result = spawnSync('bash', ['session-close.sh'], { cwd: dirname(script), encoding: 'utf8', timeout: 5000, stdio: [fd, 'pipe', 'pipe'],
        env: { PATH, HOME: c.root, CC_MEMORY_CAPTURE_CHILD: '', CC_MEMORY_SPOOL_DIR: c.spoolRoot, CLAUDE_CODE_SESSION_ID: 'sess-1' } });
      expect(receipt(result)).toEqual({ written: false, reason: 'helper-missing' });
      expect(existsSync(c.spoolRoot)).toBe(false);
    } finally { closeSync(fd); }
  });

  it('reports write-failed, not written, when the close marker cannot be written', () => {
    const c = closeCase();
    const spool = join(c.spoolRoot, 'demo', 'sess-1.jsonl');
    mkdirSync(`${spool}.close`, { recursive: true }); // 記號的位置被一個資料夾佔住，最後一步寫入會失敗
    expect(receipt(c.go())).toEqual({ written: false, reason: 'write-failed' });
  });

  it('reports node-missing instead of blaming the payload', () => {
    const c = closeCase();
    const emptyBin = join(c.root, 'empty-bin'); mkdirSync(emptyBin);
    const file = join(c.root, 'payload.json'); writeFileSync(file, JSON.stringify(c.payload));
    const fd = openSync(file, 'r');
    try {
      const result = spawnSync('/bin/bash', [script], { encoding: 'utf8', timeout: 5000, stdio: [fd, 'pipe', 'pipe'],
        env: { PATH: emptyBin, HOME: c.root, CC_MEMORY_CAPTURE_CHILD: '', CC_MEMORY_SPOOL_DIR: c.spoolRoot, CLAUDE_CODE_SESSION_ID: 'sess-1' } });
      expect(receipt(result)).toEqual({ written: false, reason: 'node-missing' });
      expect(existsSync(c.spoolRoot)).toBe(false);
    } finally { closeSync(fd); }
  });
});

it.each(['personal', 'child'])('does not write any marker for a valid %s request', mode => {
  const c = closeCase({ project: mode === 'personal' ? '__personal__' : 'demo' });
  const env = { CLAUDE_CODE_SESSION_ID: c.sessionId, CC_MEMORY_CAPTURE_CHILD: mode === 'child' ? '1' : '' };
  expect(receipt(c.go(env))).toEqual({ written: false, reason: mode === 'personal' ? 'project-excluded' : 'capture-child' });
  expect(existsSync(c.spoolRoot)).toBe(false);
});
