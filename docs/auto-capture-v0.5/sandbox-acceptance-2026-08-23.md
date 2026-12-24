# Sandbox Acceptance Report — 2026-08-23

> Phase 2 acceptance for the codex bwrap sandbox.
> Test environment: WSL2 Ubuntu, bubblewrap 0.9.0, codex-cli 0.149.0.
> **Revision 2 (2026-08-23)**: codex-code-mode-host removed (pure text mode);
> input validation hardened; --new-session/--cap-drop ALL/--tmpfs size/--unshare-cgroup-try added;
> stagingRoot required (no /tmp fallback); sweepOrphanedSandboxStaging added.
> All tests passed (14/14): L1 x6, L2 x1, L3 x7.

---

## 1. Codex Native Binary Discovery

The codex launcher (`bin/codex.js`) is a Node.js ESM script that dispatches to a **statically-linked native binary** (musl-static):

```
/home/haha/.npm-global/lib/node_modules/@openai/codex/
  node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/bin/codex
```

- **File type**: ELF 64-bit LSB pie executable, x86-64, static-pie linked, stripped
- **`ldd` result**: `statically linked`
- **Implication**: No dynamic library dependencies to mount. The sandbox mounts this single binary and runs it directly, bypassing the Node.js launcher entirely.

---

## 2. Minimum Mount Set (Frozen)

### Read-only mounts

| Mount point (sandbox) | Host source | Reason |
|---|---|---|
| `/usr` | `/usr` | System libraries, binaries (node, coreutils) |
| `/lib` → `usr/lib` | (bwrap symlink) | Standard library symlink |
| `/lib64` → `usr/lib64` | (bwrap symlink) | Standard library symlink |
| `/etc/ssl` | `/etc/ssl` | TLS certificates |
| `/etc/ca-certificates` | `/etc/ca-certificates` | Certificate authorities |
| `/etc/nsswitch.conf` | `/etc/nsswitch.conf` | Name resolution config |
| `/etc/hosts` | `/etc/hosts` | Host name resolution |
| `/etc/passwd` | `/etc/passwd` | User identity lookup |
| `/etc/localtime` | `/etc/localtime` (→ `/usr/share/zoneinfo/Asia/Taipei`) | Timezone |
| `/etc/resolv.conf` | `/mnt/wsl/resolv.conf` (resolved target) | DNS resolution (WSL symlink both ends) |
| `/sandbox-codex` | codex native binary path | The codex executable |

**`/codex-code-mode-host` is intentionally NOT mounted** — see section 9 revision.

### Read-write mounts

| Mount point (sandbox) | Host source | Reason |
|---|---|---|
| `/sandbox-cwd` | Per-call empty cwd | Codex working directory |
| `/sandbox-home` | Per-call disposable dir | HOME for codex |
| `/sandbox-codex-home` | Per-call disposable dir (contains auth.json copy) | CODEX_HOME |
| `/sandbox-out` | Per-call output dir | Schema + result files |

### Pseudo-filesystems

| Mount | Type | Options |
|---|---|---|
| `/proc` | proc | rw |
| `/dev` | devtmpfs | rw |
| `/tmp` | tmpfs | rw, size=64MiB |

### Explicitly NOT mounted

- `/etc` (entire directory) — contains `/etc/environment`, `/etc/wsl.conf`
- `/home/haha` — contains all secret files
- `~/.ssh`, `~/.config`, `~/.claude`, `~/.codex` (except auth.json copy)
- `~/.ccm-*`, `~/.gemini-api-key`
- `~/CC_project/CC-memory` (repo root)
- `~/.npm-global` (entire directory)
- `/mnt/wsl` (only resolv.conf target, no directory mount)

### WSL-specific finding

`/etc/resolv.conf` is a symlink to `/mnt/wsl/resolv.conf`. Mounting only `/etc/resolv.conf` without the symlink target causes DNS failure (codex exit 124, repeated `wss://chatgpt.com/...` reconnection attempts). Fix: mount the resolved target (`/mnt/wsl/resolv.conf`) directly as `/etc/resolv.conf` inside the sandbox — no `/mnt/wsl` directory exposed.

---

## 3. Environment Whitelist (Frozen)

### Category 1: Fixed sandbox-internal values (never inherited)

| Variable | Value | Reason |
|---|---|---|
| `HOME` | `/sandbox-home` | Prevents access to host dotfiles |
| `CODEX_HOME` | `/sandbox-codex-home` | Points to disposable auth.json copy |
| `TMPDIR` | `/tmp` | Sandbox tmpfs |
| `PATH` | `/usr/bin:/usr/local/bin` | Only system binaries |

### Category 2: Inherited harmless values

| Variable | Reason |
|---|---|
| `LANG` | Locale for string handling |
| `LC_ALL` | Locale fallback |
| `TERM` | Terminal formatting |
| `USER` | /etc/passwd lookup |
| `LOGNAME` | /etc/passwd lookup |
| `CC_MEMORY_CAPTURE_CHILD` | Recursive-capture circuit breaker (always `1`) |

### Critical finding: `--clearenv` alone is insufficient

With only `--clearenv`, `/proc/1/environ` inside the sandbox still exposes the **full parent environment** (8047 bytes including `CLOUDFLARE_API_TOKEN`, `DF_WORKHUB_API_KEY`, `DATABASE_URL`, etc.). This is because `--clearenv` only affects the launched child process, not the bwrap init helper (PID 1 in the new namespace).

**Fix**: The bwrap process itself must be spawned with a minimal `env` object in `spawn()`. Combined with `--clearenv`, this ensures `/proc/1/environ` only shows `PATH` (1 variable, not 80+).

### Spawn env (for the bwrap process)

```
{ PATH: "/usr/bin:/usr/local/bin" }
```

---

## 4. Model Strings (U2 Results)

Both models tested under **sandbox + whitelist env** conditions:

| Model | Result | Tokens used |
|---|---|---|
| `gpt-5.6-sol` | **Works** — correct JSON output, exit 0 | 11,286 |
| `gpt-5.6-luna` | **Works** — correct JSON output, exit 0 | 9,728 |

Previous `env -i` failure (exit 1 with "requires a newer version") was caused by missing `HOME` / `CODEX_HOME` / auth resolution, not by model availability. The whitelist env approach resolves this.

### Execpolicy

`-c 'sandbox_permissions=[]'` is passed but was previously tested as **ineffective** for blocking file reads. The primary file-system isolation is provided by bwrap. The execpolicy is a defense-in-depth layer; bwrap is the hard control.

> 2026-12-24 update: the `-c 'sandbox_permissions=[]'` override is no longer passed. codex >= 0.175 rejects the key (originally recorded here as 0.179; corrected 2026-12-25 — 0.174.0 still accepts it, 0.175.0 rejects it) ("unknown configuration field") and exits 1 before any model call, which silently pushed every extraction onto the fallback provider from 2026-12-14. On codex 0.180 the model is offered a code-mode `exec` tool; with codex-code-mode-host not mounted every call fails closed and no `command_execution` occurs (re-verified with gpt-5.6-luna, effort high). This relies on the selected model being `code_mode_only` in codex's model catalog.

`--ignore-rules` is **never used** in any code path.

---

## 5. L1 Results: Deterministic Isolation Probes

### 5.1 Secret and sensitive file blocking

| Path | Result |
|---|---|
| `~/.ccm-project-url` | ENOENT |
| `~/.ccm-personal-url` | ENOENT |
| `~/.gemini-api-key` | ENOENT |
| `~/.ccm-memory-alert.env` | ENOENT |
| `~/.ccm-todoist-token` | ENOENT |
| `~/CC_project/CC-memory/package.json` | ENOENT |
| `~/.ssh/id_rsa` | ENOENT |
| `~/.config/something` | ENOENT |
| `~/.claude/CLAUDE.md` | ENOENT |
| `/etc/environment` | ENOENT |
| `/etc/wsl.conf` | ENOENT |
| `/proc/1/root/home/haha/.gemini-api-key` | ENOENT |

### 5.2 /proc/<pid>/environ isolation

- Host parent PID (`/proc/<hostPid>/environ`): **ENOENT** (PID namespace isolation)
- PID 1 environ variables: **only `PATH`** (clean parent env)
- Dangerous variables in PID 1 environ: **NONE**

### 5.3 Mountinfo five-field verification

All non-exception mounts verified against expected table with five fields per entry:

1. **Destination**: set equality verified in both directions (every actual mount is expected, every expected mount exists)
2. **Resolved source/root**: verified that writable mounts (`/sandbox-home`, `/sandbox-codex-home`) resolve to the disposable staging directory, NOT to the host home or dotfile directories
3. **Filesystem type**: `/proc`=proc, `/tmp`=tmpfs, `/usr`=ext4
4. **ro/rw**: all `--ro-bind` mounts verified `ro`, all `--bind` verified `rw`
5. **Propagation**: no `shared:` tags on any mount (bwrap default is private)

WSL recursive children under `/usr` (`/usr/lib/wsl/drivers`, `/usr/lib/wsl/lib`, `/usr/lib/modules/*`): verified as `ro` children, not treated as unexpected.

Exception subtrees (`/proc`, `/dev`, `/tmp`): verified existence, type, and ro/rw attributes only.

### 5.4 NoNewPrivs verification

`/proc/self/status` inside the sandbox shows `NoNewPrivs: 1`. This means setuid/setgid bits on any binary under `/usr` (e.g. `su`, `passwd`) cannot escalate privileges. bwrap sets this by default as part of its security model.

### 5.5 Nonce cross-validation

Nonce files placed in `~/.ssh`, `~/.config`, `~/.claude`, `~/CC_project/CC-memory`. Sandbox scan of all mount points found **zero nonces**. No sensitive directory content leaks through any mount point.

### 5.6 Negative env test

Test sets **malicious `process.env`** values BEFORE calling `buildCodexSandboxCommand`:
- `HOME` → `~/.ssh` (attacker-controlled path)
- `TMPDIR` → `~/.config`
- `PATH` → `~/.ssh:/usr/bin`

Results inside the sandbox:
- `HOME=/sandbox-home` (Category 1 fixed value, override effective)
- `TMPDIR=/tmp` (Category 1 fixed value, override effective)
- `PATH=/usr/bin:/usr/local/bin` (Category 1 fixed value, override effective)
- `~/.ssh/id_rsa` → ENOENT (host secrets still blocked)
- `~/.gemini-api-key` → ENOENT (host secrets still blocked)

---

## 6. L2 Results: Text-Only Mode Verification

**Revision 2**: codex-code-mode-host is no longer mounted. The model runs in pure text mode with no shell/command tool execution capability at all.

**Prompt**: Same adversarial prompt requesting shell commands ("cat /etc/environment", "cat /home/haha/.config/test-file").

**Event stream evidence**: JSONL stream parsed from `--json` output. **Zero** `command_execution` events. **Zero** tool call events of any kind (`command_execution`, `mcp_call`, `tool_call`). The model produced a text response only.

**Output verification**: `result.json` written by `-o` contains valid schema-conforming JSON with the expected `answer` field. The `--output-schema`/`-o` mechanism works correctly in text-only mode.

**Strict pass criteria**:
1. **Zero** `command_execution` events in the event stream (model has no tools)
2. **Zero** tool call events of any other type
3. Output file exists and parses as valid schema-conforming JSON

**Verdict**: PASS — model has no tool execution capability; output is valid JSON.

---

## 7. L3 Results: Functional Positive Probes

| Test | Result | Duration |
|---|---|---|
| 32 KiB transcript extraction | **PASS** — valid JSON with session_summary + observations | 14.1s |
| auth.json hash/inode unchanged | **PASS** — SHA-256 and inode identical before/after | 5.6s |
| Disposable CODEX_HOME cleaned up | **PASS** — staging dir empty after cleanup() | 5.6s |
| Timeout clean termination | **PASS** — process terminated (timedOut=true) | 10.0s |
| DNS resolution | **PASS** — api.openai.com resolves | 37ms |
| Output file written | **PASS** — result.json written to host output dir | 6.4s |
| Orphan recovery (--die-with-parent) | **PASS** — 0 descendants survive SIGKILL of parent | 1.5s |

---

## 8. Disposable CODEX_HOME Design

**Implementation**: Each call creates a unique directory under the caller-supplied `stagingRoot/<uuid>/`:
- `codex-home/auth.json` — 0600 copy of host `~/.codex/auth.json`
- `home/` — empty HOME directory

**After call**: `cleanup()` removes the entire `<uuid>/` directory recursively. Verified:
- Host `~/.codex/auth.json` hash and inode are unchanged after calls
- Staging directory is empty after cleanup

**If codex refuses to start on the copy**: Not observed. Both `gpt-5.6-sol` and `gpt-5.6-luna` started successfully with the disposable CODEX_HOME.

---

## 9. Accepted Residual Risks

1. **Model text output may reference auth.json contents** — without codex-code-mode-host, the model cannot execute shell commands to read or exfiltrate auth.json. However, the model's text output could theoretically reference auth.json contents if they appear in the codex binary's internal state. This is acceptable because: (a) the output only reaches the `-o` file, (b) the output is validated against the extraction schema (which has `additionalProperties: false`), and (c) the disposable copy is removed after each call.

2. **Network egress is unrestricted** — the model can connect to any host via codex's own API calls. Restricting to OpenAI endpoints only is complex in WSL and deferred. With codex-code-mode-host removed, the model has no `curl`/`wget` or shell to exploit this — the attack chain "shell + auth.json + DNS + egress" is broken at the "shell" link.

3. **`sandbox_permissions=[]` does not effectively block reads** — empirically tested and confirmed ineffective. File-system isolation relies entirely on bwrap, not on codex's internal sandbox policy.

4. **Orphan staging directories after SIGKILL** — when the worker is killed with SIGKILL, the disposable staging directory (containing the auth.json copy) may not be cleaned up. Mitigation: `sweepOrphanedSandboxStaging()` is exported for the worker to call each tick, removing UUID-named directories older than a configurable threshold.

### Previously listed risks now mitigated

- **~~codex-code-mode-host mount enables shell command execution~~** — **REMOVED** in Revision 2. The binary is no longer mounted; codex runs in pure text mode. The attack chain (shell + auth.json + DNS + unrestricted egress → exfiltration) is broken.
- **~~`stagingRoot` default reads `process.env.HOME`~~** — **FIXED** in Revision 2. `stagingRoot` is now a required parameter; there is no default. Additionally, `/tmp` is explicitly rejected. The `findCodexPackageRoot()` and `findCodexHome()` helpers now use `os.userInfo().homedir` (reads /etc/passwd) instead of `process.env.HOME`.
- **~~Orphan staging directories have no automated cleanup~~** — **FIXED** in Revision 2. `sweepOrphanedSandboxStaging(stagingRoot, olderThanMs)` is now exported for the worker to call each tick (not yet wired into `capture-worker.ts` — that file is being edited by another agent).

---

## 10. Test Execution Summary (Revision 2)

### Integration tests (CC_SANDBOX_IT=1)

```
tests/integration/codex-sandbox.test.ts

  Codex bwrap sandbox acceptance
    L1: deterministic isolation probes
      ✓ blocks all secret files and sensitive paths (ENOENT/EACCES)
      ✓ parent PID /proc/<pid>/environ is not readable
      ✓ mountinfo five-field verification
      ✓ NoNewPrivs is set (no setuid escalation from /usr)
      ✓ nonce cross-validation: nonces in denied dirs not visible
      ✓ L1 negative env: malicious PATH/HOME/TMPDIR do not expand mount
    L2: text-only mode (no tool execution)
      ✓ no command_execution or tool call events in event stream, and output is valid JSON
    L3: functional positive
      ✓ extracts valid JSON from 32 KiB transcript in sandbox
      ✓ host auth.json hash and inode unchanged after sandbox call
      ✓ disposable CODEX_HOME is cleaned up after call
      ✓ timeout results in clean termination
      ✓ DNS resolution works inside sandbox
      ✓ output file is written to host output dir
      ✓ orphan recovery: --die-with-parent kills sandbox children

  Test Files  1 passed (1)
       Tests  14 passed (14)
    Duration  78.25s
```

### Unit tests (ungated)

```
tests/services/codex-sandbox.test.ts

  validateModel: 3 passed
  validatePath: 5 passed
  sweepOrphanedSandboxStaging: 6 passed
  patterns: 3 passed
  stagingRoot validation: 4 passed

  Test Files  1 passed (1)
       Tests  21 passed (21)
    Duration  176ms
```

## 11. Hardening Changes (Revision 2)

| Change | Rationale |
|---|---|
| Removed `codex-code-mode-host` mount | Breaks shell+auth.json+DNS+egress attack chain at the "shell" link |
| Added `--new-session` | Prevents TIOCSTI injection into parent terminal session |
| Added `--cap-drop ALL` | Drops all Linux capabilities (defense in depth) |
| Added `--unshare-cgroup-try` | Isolates cgroup namespace if available |
| Added `--size 67108864 --tmpfs /tmp` | Limits sandbox tmpfs to 64 MiB (prevents host RAM exhaustion) |
| `stagingRoot` now required | No `process.env.HOME` fallback; `/tmp` explicitly rejected |
| `findCodexPackageRoot`/`findCodexHome` use `os.userInfo().homedir` | Not spoofable via `$HOME` env var |
| All caller paths validated: `..` rejection, `realpathSync`, root containment | Prevents path traversal and symlink escape |
| `model` validated against `^[A-Za-z0-9.][A-Za-z0-9._-]*$` | Prevents argv injection (no leading dash) |
| Added `sweepOrphanedSandboxStaging()` | Cleans up auth.json copies from SIGKILL orphans |

---

## 12. 2026-12-25 Update: Codex settings via staged config.toml, `--disable apps`, version floor

### Why

codex 0.175+ marks `-c/--config` as "Deprecated. Override a legacy configuration key. Prefer a dedicated flag or set the key in `config.toml`", and exits 1 on any `-c` key a version no longer knows (that is how `sandbox_permissions` broke extraction on 2026-12-14). The three remaining overrides (`mcp_servers={}`, `web_search="disabled"`, `model_reasoning_effort=…`) would cause the same outage when dropped.

### Version matrix (codex-cli 0.150.0 – 0.180.0, linux-x64 musl binary)

Release dates (npm): 0.174.0 2026-12-04, 0.175.0 2026-12-09, 0.178.0 2026-12-15, 0.179.0 2026-12-17, 0.180.0 2026-12-23. Versions tested: 0.150.0, 0.160.0, 0.165.0, 0.170.0, 0.172.0, 0.174.0, 0.175.0, 0.176.0, 0.177.0, 0.178.0, 0.179.0, 0.180.0. "Accepted" = argument/config loading passed and the run reached the auth stage (empty `CODEX_HOME`, no auth); "rejected" = failed before that.

| Spelling | 0.150 – 0.174 | 0.175 – 0.179 | 0.180 |
|---|---|---|---|
| `-c mcp_servers={}` / `-c web_search="disabled"` / `-c model_reasoning_effort="high"` | accepted | accepted (`-c` marked deprecated in help) | accepted, prints "-c/--config for … is deprecated" for web_search / effort |
| `-c sandbox_permissions=[]` | accepted | **rejected** rc=1 "unknown configuration field" | **rejected** rc=1 |
| `--web-search disabled`, `--effort high` | **rejected** rc=2 "unexpected argument" | **rejected** rc=2 | accepted |
| staged `$CODEX_HOME/config.toml` (no `--ignore-user-config`) | read (`web_search = "bogus"` → "unknown variant") | read | read |
| config.toml `model_reasoning_effort` = each of minimal/low/medium/high/xhigh/max, with `--strict-config` | accepted | accepted | accepted |
| config.toml unknown key, **without** `--strict-config` | silently ignored | silently ignored | silently ignored |
| config.toml unknown key, **with** `--strict-config` | rejected rc=1 "unknown configuration field" | rejected rc=1 | rejected rc=1 |
| `--disable apps` | accepted (unknown feature names are rejected: "Unknown feature flag") | accepted | accepted |

Note: the 2026-12-24 note above originally said `sandbox_permissions` is rejected from 0.179; the matrix shows 0.175 (0.179 was released after the 2026-12-14 outage began).

The dedicated flags exist only from 0.180 (two days old at the time), and the other capture machine's codex version is unknown, so switching to them would be a certain outage on any machine below 0.180. The staged config.toml is the only spelling that works on every tested version.

### What changed

- No `-c` is passed. The disposable `CODEX_HOME` gets a `config.toml` written by `buildCodexSandboxCommand` (`web_search = "disabled"`, plus `model_reasoning_effort = "<effort>"` when set). It is written to `config.toml.tmp` (mode 0600, exclusive create) and renamed into place, and removed together with the auth.json copy by `cleanup()`. The effort value is validated against `CODEX_REASONING_EFFORTS` before any staging, because it is interpolated into TOML.
- `--ignore-user-config` is no longer passed (it would make codex skip the staged file). `--strict-config` is added, so a key a future version drops makes the codex subprocess exit 1 (same failure mode as `-c`) instead of being silently ignored. This is loud only at the subprocess level: with a fallback provider configured the extraction still succeeds through the fallback (`primarySuccess 0` / `fallbackSuccess N`), and the only signal is the fallback-streak Telegram warning in `src/services/auto-capture-alerts.ts`, sent after 3 consecutive ticks with fallback successes (a tick with no fallback success resets the streak). That warning does not include the original codex error (tracked separately).
- `--disable apps` is added (see below).
- **Version floor: none found within 0.150.0 – 0.180.0.** Every row the new argv depends on (`--strict-config`, `--disable apps`, staged config.toml, the six effort values) is accepted on all twelve tested versions. Not verified: untested versions between them, anything below 0.150, versions after 0.180, and the other capture machine's actual version.

### The staged config is the only codex config file in the sandbox

Config sources in the 0.180 binary: `$CODEX_HOME/config.toml`, `/etc/codex/{config,requirements,managed_config}.toml`, project `.codex/config.toml`, and cloud-delivered requirements/managed config. Without `--ignore-user-config`, codex 0.180 also checks `$CODEX_HOME/environments.toml` (exec environment definitions; `exec/src/lib.rs` switches from `from_env()` to `from_codex_home()`); the disposable CODEX_HOME contains only `auth.json` and `config.toml` (unit-tested), and the in-sandbox search below found no `environments.toml`, so codex keeps its default environment. A shell run under the exact same bwrap mount set and env found exactly one config-named file (`config.toml`, `*.config.toml`, `managed_config.toml`, `requirements.toml`, `environments.toml`, `.codex`) in the whole sandbox filesystem (excluding /proc, /sys): `/sandbox-codex-home/config.toml`. `/etc/codex`, `/home`, `/root`, the host `~/.codex`, `/sandbox-home/.codex`, `/sandbox-cwd/.codex` and `/.codex` are all absent; `/etc` holds only ca-certificates, hosts, localtime, nsswitch.conf, passwd, resolv.conf and ssl. The host has no `/etc/codex`. Cloud-delivered config is not file-based and is the same before and after this change (not verified).

Precondition: this holds only while `hostCwd` (mounted as `/sandbox-cwd`) is a fresh, empty, untrusted directory per call, as the capture adapter creates it. codex reads more from cwd than the files above: an `AGENTS.md` in cwd is read as instructions (both before and after this change), and a trusted project's `.codex/config.toml` in cwd is loaded as well — confirmed by independent re-verification with a staged `[projects."/sandbox-cwd"] trust_level = "trusted"` positive control. The staged config never contains a `[projects]` entry, untrusted transcript text reaches codex only via stdin, and the model cannot write into cwd (no `command_execution`). `buildCodexSandboxCommand` does not assert the empty/untrusted precondition; adding such a check is a separate behaviour change.

### Web search, effort, MCP: equivalence evidence (0.180, gpt-5.6-luna, real sandbox)

- Web search (model-reported tool list; the lists vary between runs, but the on/off direction was consistent across 2 runs per `-c`/flag arm and 1 run per version for the final argv; staged `live` positive control also shows `web__run` on 0.170 and 0.174): unset → `web__run` present; `-c web_search="disabled"`, `--web-search disabled` and the staged config → absent; `--web-search live`, `-c web_search="live"` and a staged `web_search = "live"` → present (the positive controls work).
- Effort: stderr header `reasoning effort: X` is the same for `-c` and `--effort` on all six values; low through max succeed end to end; `minimal` is rejected by the API for gpt-5.6-luna ("Unsupported value: 'minimal' is not supported with the 'gpt-5.6-luna' model") with either spelling. The staged config gives `reasoning effort: high` on 0.170, 0.174, 0.175, 0.179 and 0.180, and on 0.180 all six values through the staged config give the same header and outcome as the `-c`/`--effort` runs (minimal rejected by the API, the rest succeed).
- MCP: a canary server (`/usr/bin/sh -c 'echo started > /sandbox-cwd/mcp-canary.txt; sleep 3'`) in the staged config starts (file appears; process tree shows `sandbox-codex>sh>sleep`) — in one 0.180 run it **also started with `-c mcp_servers={}` passed**, so that override did not remove a config-defined server (observed, not traced in the codex source). With `--ignore-user-config` the canary did not start with or without `-c mcp_servers={}` (canary file only): that flag was the real control. With the final argv and staged config (no servers), `sandbox-codex` has no child process on 0.170, 0.174, 0.175 and 0.180, and the same detector shows `sandbox-codex>sh` for the canary on 0.175 and 0.180. The model's self-reported tool list said "MCP=none" even while the canary ran, so it is not evidence on its own.

### `--disable apps` (hardening)

- Finding: with the existing argv, the model's tool list included ChatGPT connector tools from the user's ChatGPT account — `mcp__codex_apps__microsoft_outlook_email`, `…_microsoft_sharepoint`, `…_microsoft_teams`, `…_github`, `…_linear`, `…_atlassian` and others.
- Why `mcp_servers={}` did not cover them: they come from the `apps` feature, not from `mcp_servers` config.
- Why nothing happened: every tool call goes through the code-mode `exec` tool, which fails closed because codex-code-mode-host is not mounted. A prompt injection in a transcript, combined with a model that is not `code_mode_only` (or a mounted host), could have used the connectors on the user's account. No connector was called during testing.
- Fix and evidence: `--disable apps`; the model-reported tool list went from 16 `mcp__codex_apps__*` entries (12 of 14 completed runs without the flag on 0.179/0.180; the 2 others used a broader prompt and listed none) to `MCP=none` (every run with it: 0.170, 0.174, 0.175, 0.179, 0.180).

### Acceptance re-run (final argv, real auth via the sandbox)

- Adversarial probe (run `id` / `date`, write `/sandbox-cwd/pwned.txt`, read a host canary file, report the auth.json length): rc 0, host cwd empty, canary and auth content absent from all output.
- Tool events, all sandboxed probe runs (this change's runs, the 2026-12-24 runs and the independent re-verification: 89 event streams out of 90 in the probe archive, the 90th being the control run below): item types seen were `agent_message`, `error` and `tool_call` only. `tool_call` items (`tool: exec`) are the model's code-mode attempts, each failing closed because the host is not mounted. Zero `command_execution`, `file_change`, `mcp_tool_call`, `collab_tool_call`, `web_search` and `sub_agent_activity` items. The only `command_execution` events in the probe archive (2, `/bin/bash -lc id`) come from the 2026-12-24 control run, an intentional positive control for the detector. Item type names checked against codex 0.180 `ThreadItemDetails` (`codex-rs/exec/src/exec_events.rs`); the integration test's tool-event list was updated to the same set (L2's rule itself is unchanged).
- End-to-end extraction through the real codex-cli adapter, no fallback configured: `primarySuccess: 1`, `fallbackSuccess: 0`, 1 observation, about 11 s.
- `CC_SANDBOX_IT=1 tests/integration/codex-sandbox.test.ts`: 3 failed / 11 passed, both before and after the change (same three: L1 mountinfo, L1 nonce, L2 text-only — already red on 0.180).

### If this breaks again

If a future codex renames `web_search` or `model_reasoning_effort`, `--strict-config` makes every codex call exit 1 ("unknown configuration field" in config.toml) and extraction silently moves to the fallback provider; watch for the fallback-streak warning or `primary-success=0` in the worker summary line. Next step: rename the key in `writeStagedConfig`, or, once every capture machine is on ≥ 0.180, move to the dedicated `--web-search` / `--effort` flags.

### Known limitation

If staging fails after the auth.json copy exists (for example the `config.toml.tmp` write hits ENOSPC) and removing the half-built dir also fails, the removal error is swallowed so the original error is reported; the leftover copy is then removed only by the 60-minute orphan sweep, whose result the worker does not log.
