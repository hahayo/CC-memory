// tests/services/codex-sandbox.test.ts
//
// Unit tests for codex-sandbox.ts: input validation, sweep logic, and
// model string validation. These tests do NOT require bwrap or codex CLI
// and run ungated (no CC_SANDBOX_IT needed).

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// fs instrumentation, pass-through by default so fixtures use the real fs:
//   - failStagedConfigWrite: throw ENOSPC when writing config.toml.tmp
//   - writes: every path given to mkdirSync / copyFileSync / writeFileSync
//     (lets a test prove nothing was ever created, not just cleaned up)
const fsFault = vi.hoisted(() => ({ failStagedConfigWrite: false, writes: [] as string[] }));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    mkdirSync: ((...args: Parameters<typeof actual.mkdirSync>) => {
      fsFault.writes.push(String(args[0]));
      return actual.mkdirSync(...args);
    }) as typeof actual.mkdirSync,
    copyFileSync: ((...args: Parameters<typeof actual.copyFileSync>) => {
      fsFault.writes.push(String(args[1]));
      return actual.copyFileSync(...args);
    }) as typeof actual.copyFileSync,
    writeFileSync: ((...args: Parameters<typeof actual.writeFileSync>) => {
      fsFault.writes.push(String(args[0]));
      if (fsFault.failStagedConfigWrite && String(args[0]).endsWith('config.toml.tmp')) {
        throw Object.assign(new Error('ENOSPC: no space left on device, open'), { code: 'ENOSPC' });
      }
      return actual.writeFileSync(...args);
    }) as typeof actual.writeFileSync,
  };
});
import {
  mkdirSync,
  writeFileSync,
  existsSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
} from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  sweepOrphanedSandboxStaging,
  isCodexReasoningEffort,
  CODEX_REASONING_EFFORTS,
  _testing,
  type CodexReasoningEffort,
} from '../../src/services/codex-sandbox.js';

const { validateModel, validatePath, MODEL_PATTERN, UUID_PATTERN } = _testing;

// ---------------------------------------------------------------------------
// Test fixtures
// ---------------------------------------------------------------------------

let testRoot: string;

beforeEach(() => {
  testRoot = join(
    process.env.HOME ?? '/tmp',
    '.cache', 'cc-memory', 'codex-sandbox-unit-tests',
    randomUUID(),
  );
  mkdirSync(testRoot, { recursive: true, mode: 0o700 });
});

afterEach(() => {
  fsFault.failStagedConfigWrite = false;
  fsFault.writes.length = 0;
  try {
    rmSync(testRoot, { recursive: true, force: true });
  } catch { /* best-effort */ }
});

// ---------------------------------------------------------------------------
// validateModel
// ---------------------------------------------------------------------------

describe('validateModel', () => {
  it('accepts valid model strings', () => {
    const valid = [
      'gpt-5.6-sol',
      'gpt-5.6-luna',
      'o3',
      'claude-opus-4-6',
      'model_v2.1',
      'a',
      '1model',
      '.hidden-model',
    ];
    for (const m of valid) {
      expect(() => validateModel(m)).not.toThrow();
    }
  });

  it('rejects model strings starting with a dash', () => {
    expect(() => validateModel('--ignore-rules')).toThrow('Invalid model string');
    expect(() => validateModel('-o')).toThrow('Invalid model string');
    expect(() => validateModel('-model')).toThrow('Invalid model string');
  });

  it('rejects model strings with special characters', () => {
    expect(() => validateModel('model;rm -rf /')).toThrow('Invalid model string');
    expect(() => validateModel('model$(evil)')).toThrow('Invalid model string');
    expect(() => validateModel('model name')).toThrow('Invalid model string');
    expect(() => validateModel('model/path')).toThrow('Invalid model string');
    expect(() => validateModel('')).toThrow('Invalid model string');
  });
});

// ---------------------------------------------------------------------------
// validatePath
// ---------------------------------------------------------------------------

describe('validatePath', () => {
  it('rejects paths containing ".." segments', () => {
    expect(() => validatePath('/a/../b', 'test')).toThrow("'..'");
  });

  it('rejects relative paths', () => {
    expect(() => validatePath('relative/path', 'test')).toThrow('absolute path');
  });

  it('accepts valid absolute paths that exist', () => {
    const dir = join(testRoot, 'valid-dir');
    mkdirSync(dir);
    const result = validatePath(dir, 'test');
    expect(result).toBeTruthy();
    expect(result.startsWith('/')).toBe(true);
  });

  it('validates path is under expected root', () => {
    const dir = join(testRoot, 'sub');
    mkdirSync(dir);
    // This should pass — dir is under testRoot
    expect(() => validatePath(dir, 'test', testRoot)).not.toThrow();
  });

  it('rejects path outside expected root', () => {
    expect(() => validatePath('/usr/bin', 'test', testRoot)).toThrow('outside expected root');
  });
});

// ---------------------------------------------------------------------------
// sweepOrphanedSandboxStaging
// ---------------------------------------------------------------------------

describe('sweepOrphanedSandboxStaging', () => {
  it('removes UUID-named directories older than threshold', () => {
    const stagingRoot = join(testRoot, 'staging');
    mkdirSync(stagingRoot);

    // Create two old UUID dirs
    const oldId1 = randomUUID();
    const oldId2 = randomUUID();
    const oldDir1 = join(stagingRoot, oldId1);
    const oldDir2 = join(stagingRoot, oldId2);
    mkdirSync(join(oldDir1, 'codex-home'), { recursive: true });
    mkdirSync(join(oldDir2, 'codex-home'), { recursive: true });
    writeFileSync(join(oldDir1, 'codex-home', 'auth.json'), '{"key":"old1"}');
    writeFileSync(join(oldDir2, 'codex-home', 'auth.json'), '{"key":"old2"}');

    // Backdate mtime to 2 hours ago
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    utimesSync(oldDir1, twoHoursAgo, twoHoursAgo);
    utimesSync(oldDir2, twoHoursAgo, twoHoursAgo);

    // Create one fresh UUID dir (should NOT be removed)
    const freshId = randomUUID();
    const freshDir = join(stagingRoot, freshId);
    mkdirSync(join(freshDir, 'codex-home'), { recursive: true });
    writeFileSync(join(freshDir, 'codex-home', 'auth.json'), '{"key":"fresh"}');

    const result = sweepOrphanedSandboxStaging(stagingRoot, 60 * 60 * 1000); // 1 hour

    expect(result.removed.sort()).toEqual([oldDir1, oldDir2].sort());
    expect(result.errors).toEqual([]);
    expect(existsSync(oldDir1)).toBe(false);
    expect(existsSync(oldDir2)).toBe(false);
    expect(existsSync(freshDir)).toBe(true);
  });

  it('ignores non-UUID-named entries', () => {
    const stagingRoot = join(testRoot, 'staging-notuuid');
    mkdirSync(stagingRoot);

    // Create a non-UUID named directory
    const nonUuid = join(stagingRoot, 'not-a-uuid-dir');
    mkdirSync(nonUuid);
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    utimesSync(nonUuid, twoHoursAgo, twoHoursAgo);

    // Create a plain file with UUID name
    const fileId = randomUUID();
    writeFileSync(join(stagingRoot, fileId), 'not a directory');

    const result = sweepOrphanedSandboxStaging(stagingRoot, 60 * 60 * 1000);

    expect(result.removed).toEqual([]);
    expect(existsSync(nonUuid)).toBe(true);
  });

  it('returns empty result when stagingRoot does not exist', () => {
    const result = sweepOrphanedSandboxStaging(
      join(testRoot, 'nonexistent'),
      60 * 60 * 1000,
    );
    expect(result.removed).toEqual([]);
    expect(result.errors).toEqual([]);
  });

  it('returns empty result when stagingRoot is empty', () => {
    const stagingRoot = join(testRoot, 'staging-empty');
    mkdirSync(stagingRoot);

    const result = sweepOrphanedSandboxStaging(stagingRoot, 60 * 60 * 1000);
    expect(result.removed).toEqual([]);
    expect(result.errors).toEqual([]);
  });

  it('throws on non-positive olderThanMs', () => {
    expect(() => sweepOrphanedSandboxStaging(testRoot, 0)).toThrow('positive');
    expect(() => sweepOrphanedSandboxStaging(testRoot, -1)).toThrow('positive');
  });

  it('tolerates concurrent removal (ENOENT)', () => {
    const stagingRoot = join(testRoot, 'staging-race');
    mkdirSync(stagingRoot);

    const raceId = randomUUID();
    const raceDir = join(stagingRoot, raceId);
    mkdirSync(raceDir);
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    utimesSync(raceDir, twoHoursAgo, twoHoursAgo);

    // Remove it before sweep runs (simulating concurrent removal)
    rmSync(raceDir, { recursive: true });

    const result = sweepOrphanedSandboxStaging(stagingRoot, 60 * 60 * 1000);
    // Should not error — ENOENT is tolerated
    expect(result.errors).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Regex patterns
// ---------------------------------------------------------------------------

describe('patterns', () => {
  it('MODEL_PATTERN accepts valid models', () => {
    expect(MODEL_PATTERN.test('gpt-5.6-sol')).toBe(true);
    expect(MODEL_PATTERN.test('o3')).toBe(true);
    expect(MODEL_PATTERN.test('model_v2')).toBe(true);
  });

  it('MODEL_PATTERN rejects invalid models', () => {
    expect(MODEL_PATTERN.test('--ignore-rules')).toBe(false);
    expect(MODEL_PATTERN.test('-o')).toBe(false);
    expect(MODEL_PATTERN.test('')).toBe(false);
    expect(MODEL_PATTERN.test('model name')).toBe(false);
  });

  it('UUID_PATTERN matches UUID v4', () => {
    expect(UUID_PATTERN.test(randomUUID())).toBe(true);
    expect(UUID_PATTERN.test('not-a-uuid')).toBe(false);
    expect(UUID_PATTERN.test('12345678-1234-1234-1234-123456789012')).toBe(false); // wrong version nibble
  });
});

// ---------------------------------------------------------------------------
// stagingRoot validation via buildCodexSandboxCommand
// ---------------------------------------------------------------------------

describe('stagingRoot validation', () => {
  // We can't fully call buildCodexSandboxCommand without bwrap/codex,
  // but we can verify the early validation rejects bad stagingRoot values.
  // Import dynamically to test the validation path only.

  it('rejects /tmp as stagingRoot', async () => {
    const { buildCodexSandboxCommand } = await import('../../src/services/codex-sandbox.js');
    expect(() => buildCodexSandboxCommand({
      codexPackageRoot: '/nonexistent',
      hostCodexHome: '/nonexistent',
      hostOutputDir: '/nonexistent',
      hostCwd: '/nonexistent',
      model: 'gpt-5.6-sol',
      timeoutMs: 30000,
      stagingRoot: '/tmp',
    })).toThrow('/tmp');
  });

  it('rejects /tmp/sub as stagingRoot', async () => {
    const { buildCodexSandboxCommand } = await import('../../src/services/codex-sandbox.js');
    expect(() => buildCodexSandboxCommand({
      codexPackageRoot: '/nonexistent',
      hostCodexHome: '/nonexistent',
      hostOutputDir: '/nonexistent',
      hostCwd: '/nonexistent',
      model: 'gpt-5.6-sol',
      timeoutMs: 30000,
      stagingRoot: '/tmp/sub',
    })).toThrow('/tmp');
  });

  it('rejects relative stagingRoot', async () => {
    const { buildCodexSandboxCommand } = await import('../../src/services/codex-sandbox.js');
    expect(() => buildCodexSandboxCommand({
      codexPackageRoot: '/nonexistent',
      hostCodexHome: '/nonexistent',
      hostOutputDir: '/nonexistent',
      hostCwd: '/nonexistent',
      model: 'gpt-5.6-sol',
      timeoutMs: 30000,
      stagingRoot: 'relative/path',
    })).toThrow('absolute path');
  });

  it('rejects model with leading dash', async () => {
    const { buildCodexSandboxCommand } = await import('../../src/services/codex-sandbox.js');
    expect(() => buildCodexSandboxCommand({
      codexPackageRoot: '/nonexistent',
      hostCodexHome: '/nonexistent',
      hostOutputDir: '/nonexistent',
      hostCwd: '/nonexistent',
      model: '--ignore-rules',
      timeoutMs: 30000,
      stagingRoot: testRoot,
    })).toThrow('Invalid model string');
  });
});

// ---------------------------------------------------------------------------
// isCodexReasoningEffort
// ---------------------------------------------------------------------------

describe('isCodexReasoningEffort', () => {
  it('accepts every listed effort level', () => {
    for (const e of CODEX_REASONING_EFFORTS) expect(isCodexReasoningEffort(e)).toBe(true);
  });

  it('rejects unknown levels and case variants', () => {
    for (const e of ['ultra', 'High', '', 'high ', 'none']) expect(isCodexReasoningEffort(e)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// codex exec argv (fixture package root + dummy auth.json; never the real one)
// ---------------------------------------------------------------------------

// buildCodexSandboxCommand hard-requires /usr/bin/bwrap to be readable.
describe.skipIf(!existsSync('/usr/bin/bwrap'))('codex exec argv', () => {
  interface Built {
    /** bwrap options (everything before the `--` separator). */
    bwrapArgs: string[];
    codexArgs: string[];
    /** Host path of the disposable CODEX_HOME copy (bound to /sandbox-codex-home). */
    codexHomeCopy: string;
    /** config.toml content and mode, read before cleanup (null when absent). */
    config: { text: string; mode: number } | null;
    /** Entries of the disposable CODEX_HOME, read before cleanup. */
    homeEntries: string[];
    cleanup(): Promise<void>;
  }

  async function buildWithFixture(reasoningEffort?: string): Promise<Built> {
    const { buildCodexSandboxCommand } = await import('../../src/services/codex-sandbox.js');
    const pkgRoot = join(testRoot, 'pkg');
    const nativeBin = join(pkgRoot, _testing.CODEX_NATIVE_BINARY_SUBPATH);
    mkdirSync(join(nativeBin, '..'), { recursive: true });
    writeFileSync(nativeBin, '');
    const codexHome = join(testRoot, 'codex-home');
    mkdirSync(codexHome);
    writeFileSync(join(codexHome, 'auth.json'), '{"dummy":true}');
    for (const d of ['out', 'cwd', 'staging']) mkdirSync(join(testRoot, d));

    const cmd = buildCodexSandboxCommand({
      codexPackageRoot: pkgRoot,
      hostCodexHome: codexHome,
      hostOutputDir: join(testRoot, 'out'),
      hostCwd: join(testRoot, 'cwd'),
      model: 'gpt-5.6-luna',
      reasoningEffort: reasoningEffort as CodexReasoningEffort | undefined,
      timeoutMs: 30000,
      stagingRoot: join(testRoot, 'staging'),
    });
    // The host dir codex really uses: the single mount whose target is the
    // path that --setenv CODEX_HOME points at (asserted in its own test).
    const bindIdx = cmd.args.findIndex(
      (a, i) => a === '--bind' && cmd.args[i + 2] === '/sandbox-codex-home',
    );
    if (bindIdx < 0) throw new Error('no --bind <host> /sandbox-codex-home');
    const codexHomeCopy = cmd.args[bindIdx + 1];
    const configPath = join(codexHomeCopy, 'config.toml');
    const config = existsSync(configPath)
      ? { text: readFileSync(configPath, 'utf-8'), mode: statSync(configPath).mode & 0o777 }
      : null;
    return {
      bwrapArgs: cmd.args.slice(0, cmd.args.indexOf('--')),
      codexArgs: cmd.args.slice(cmd.args.indexOf('--') + 1),
      codexHomeCopy,
      config,
      homeEntries: readdirSync(codexHomeCopy).sort(),
      cleanup: () => cmd.cleanup(),
    };
  }

  // Regression: codex >= 0.175 rejects `-c sandbox_permissions=[]` with
  // "unknown configuration field" and exits 1 before any model call.
  it('does not pass the removed sandbox_permissions override', async () => {
    const b = await buildWithFixture('high');
    await b.cleanup();
    expect(b.codexArgs.some((a) => a.includes('sandbox_permissions'))).toBe(false);
  });

  // `-c/--config` is deprecated since codex 0.175 and an unknown key exits 1;
  // the dedicated --web-search/--effort flags only exist from 0.180. Settings
  // therefore go into a staged config.toml, which every version reads.
  it.each([undefined, ...CODEX_REASONING_EFFORTS])(
    'passes no -c/--config override at all (effort=%s)',
    async (effort) => {
      const b = await buildWithFixture(effort);
      await b.cleanup();
      expect(b.codexArgs).not.toContain('-c');
      expect(b.codexArgs).not.toContain('--config');
      expect(b.codexArgs).not.toContain('--effort');
      expect(b.codexArgs).not.toContain('--web-search');
    },
  );

  it('reads only the staged config.toml, strictly (no --ignore-user-config)', async () => {
    const b = await buildWithFixture('high');
    await b.cleanup();
    expect(b.codexArgs).not.toContain('--ignore-user-config');
    expect(b.codexArgs).toContain('--strict-config');
  });

  // Hardening: the `apps` feature exposes ChatGPT connector tools
  // (mcp__codex_apps__*) that `mcp_servers={}` never covered.
  it('disables the apps feature (ChatGPT connector tools)', async () => {
    const b = await buildWithFixture('high');
    await b.cleanup();
    const i = b.codexArgs.indexOf('--disable');
    expect(i).toBeGreaterThan(0);
    expect(b.codexArgs[i + 1]).toBe('apps');
  });

  it.each([undefined, ...CODEX_REASONING_EFFORTS])(
    'stages config.toml with web search off and the effort setting (effort=%s)',
    async (effort) => {
      const b = await buildWithFixture(effort);
      await b.cleanup();
      expect(b.config).not.toBeNull();
      const lines = b.config!.text.trim().split('\n').sort();
      const expected = ['web_search = "disabled"'];
      if (effort) expected.push(`model_reasoning_effort = "${effort}"`);
      expect(lines).toEqual(expected.sort());
      expect(b.config!.text).not.toContain('mcp_servers');
      expect(b.config!.mode).toBe(0o600);
    },
  );

  it('leaves only auth.json and config.toml in the disposable CODEX_HOME (no .tmp)', async () => {
    const b = await buildWithFixture('high');
    await b.cleanup();
    expect(b.homeEntries).toEqual(['auth.json', 'config.toml']);
  });

  it('cleanup removes the staged config.toml with the auth.json copy', async () => {
    const b = await buildWithFixture('high');
    expect(existsSync(join(b.codexHomeCopy, 'config.toml'))).toBe(true);
    await b.cleanup();
    expect(existsSync(b.codexHomeCopy)).toBe(false);
  });

  // The effort value is written into TOML, so an unvalidated string could
  // inject keys (e.g. an mcp_servers entry). Reject it before any staging.
  it('rejects an unknown reasoning effort before creating any staging dir', async () => {
    await expect(buildWithFixture('high"\nmcp_servers.x.command = "sh')).rejects.toThrow(/reasoning effort/i);
    const staging = join(testRoot, 'staging');
    // Never created (not created-then-removed): no fs write under staging.
    expect(fsFault.writes.filter((w) => w.startsWith(`${staging}/`))).toEqual([]);
    expect(readdirSync(staging)).toEqual([]);
  });

  // config.toml is only honoured if codex's CODEX_HOME is the dir it was
  // written to: exactly one mount targets /sandbox-codex-home, it comes from
  // the staging root, and CODEX_HOME is set to that mount target.
  it('binds the staged codex-home (with config.toml) exactly where CODEX_HOME points', async () => {
    const b = await buildWithFixture('high');
    const target = '/sandbox-codex-home';
    const setenvs = b.bwrapArgs
      .map((a, i) => (a === '--setenv' && b.bwrapArgs[i + 1] === 'CODEX_HOME' ? b.bwrapArgs[i + 2] : null))
      .filter((v) => v !== null);
    expect(setenvs).toEqual([target]);
    const mountsToTarget = b.bwrapArgs
      .map((a, i) => (/^--(ro-)?bind(-try)?$/.test(a) && b.bwrapArgs[i + 2] === target ? [a, b.bwrapArgs[i + 1]] : null))
      .filter((v) => v !== null);
    expect(mountsToTarget).toEqual([['--bind', b.codexHomeCopy]]);
    expect(b.codexHomeCopy.startsWith(`${join(testRoot, 'staging')}/`)).toBe(true);
    expect(existsSync(join(b.codexHomeCopy, 'config.toml'))).toBe(true);
    await b.cleanup();
  });

  // A failure after the auth.json copy exists must not leave that copy
  // behind: no command is returned, so the caller's cleanup() never runs.
  it('removes the disposable dir (auth.json copy) when staging the config fails', async () => {
    fsFault.failStagedConfigWrite = true;
    await expect(buildWithFixture('high')).rejects.toThrow(/ENOSPC/);
    expect(readdirSync(join(testRoot, 'staging'))).toEqual([]);
  });

  it('keeps read-only mode and never passes --ignore-rules', async () => {
    const b = await buildWithFixture('high');
    await b.cleanup();
    const s = b.codexArgs.indexOf('-s');
    expect(b.codexArgs[s + 1]).toBe('read-only');
    expect(b.codexArgs).not.toContain('--ignore-rules');
  });
});
