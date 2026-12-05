#!/usr/bin/env bash
# Local-only, best-effort. Shared by Claude Code and Codex command wrappers.
# Prints exactly one JSON receipt line on stdout and always exits 0.
refuse() { printf '{"written":false,"reason":"%s"}\n' "$1"; exit 0; }
[[ -n "${CC_MEMORY_CAPTURE_CHILD:-}" ]] && refuse capture-child
export LC_ALL=C.UTF-8
# No fallback to the current directory: a bare `bash session-close.sh` must not source a look-alike helper from the cwd.
source "${BASH_SOURCE[0]%/*}/capture-common.sh" 2>/dev/null || refuse helper-missing
command -v node >/dev/null 2>&1 || refuse node-missing
umask 077
payload="$(cat 2>/dev/null)"
mapfile -d '' -t fields < <(printf '%s' "$payload" | node -e '
const fs = require("node:fs");
try {
  const p = JSON.parse(fs.readFileSync(0, "utf8"));
  for (const k of ["session_id", "transcript_path", "cwd"]) {
    if (typeof p[k] !== "string" || !p[k] || p[k].includes("\0")) process.exit(0);
  }
  process.stdout.write([p.session_id,p.transcript_path,p.cwd].join("\0")+"\0");
} catch {}
' 2>/dev/null)
[[ ${#fields[@]} == 3 ]] || refuse invalid-payload
session_id="${fields[0]}"
transcript="${fields[1]}"

# The caller's own session id comes from the agent runtime, not from the payload.
env_ids=()
for id in "${CLAUDE_CODE_SESSION_ID:-}" "${CODEX_THREAD_ID:-}" "${CODEX_SESSION_ID:-}"; do
  [[ -n "$id" ]] && env_ids+=("$id")
done
(( ${#env_ids[@]} )) || refuse no-session-env
# Nested runtimes (one agent started from another's shell) inherit the outer id; two different ids cannot be told apart.
for id in "${env_ids[@]}"; do [[ "$id" == "${env_ids[0]}" ]] || refuse session-env-conflict; done
[[ "${env_ids[0]}" == "$session_id" ]] || refuse session-mismatch
[[ "${transcript##*/}" == *"$session_id"* ]] || refuse transcript-mismatch

resolve_project_id "${fields[2]}"
project_id="$REPLY"
[[ "$project_id" == '__personal__' || "$project_id" == 'unknown' ]] && refuse project-excluded
sanitize_segment "$project_id"
project_dir="$REPLY"
sanitize_segment "$session_id"
session_file="$REPLY"
[[ -n "${CC_MEMORY_SPOOL_DIR:-${HOME:-}}" ]] || refuse no-spool-root
spool_root="${CC_MEMORY_SPOOL_DIR:-${HOME}/.cache/cc-memory/spool}"
node - "$spool_root" "$project_dir" "$session_file" "$project_id" "$session_id" "$transcript" <<'NODE' 2>/dev/null || refuse write-failed
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const out = receipt => { fs.writeSync(1, JSON.stringify(receipt)+'\n'); process.exit(0); };
const refuse = (reason, extra) => out({ written: false, reason, ...extra });
const [rawRoot, folder, name, projectId, sessionId, transcript] = process.argv.slice(2);
const root = path.resolve(rawRoot);  // drops a trailing slash, which would make lstat follow a symlinked root
const dir = path.join(root, folder);
const spool = path.join(dir, name + '.jsonl');
for (const p of [root, dir, spool, spool+'.close', spool+'.finalize.json']) {
  try { if (fs.lstatSync(p).isSymbolicLink()) refuse('symlink'); } catch {}
}
// Projects this session was already captured in (written by the capture hooks).
let entries = [];
try { entries = fs.readdirSync(root, { withFileTypes: true }); }
catch (error) { if (error.code !== 'ENOENT') refuse('spool-unreadable'); }  // cannot verify is not the same as nothing recorded
const captured = entries.filter(e => e.isDirectory()).map(e => e.name).filter(d => {
  try { return fs.lstatSync(path.join(root, d, name + '.jsonl')).isFile(); } catch { return false; }
}).sort();
if (captured.length && !captured.includes(folder)) refuse('project-mismatch', { expected_projects: captured });
let size;
try {
  const info = fs.lstatSync(transcript);
  if (!info.isFile()) refuse('transcript-mismatch');  // a symlink could carry this id in its name and point at another conversation
  size = info.size;
} catch { refuse('transcript-missing'); }
try {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.appendFileSync(spool, JSON.stringify({project_id: projectId, session_id: sessionId,
    transcript_path: transcript, hwm_offset: size})+'\n', { mode: 0o600 });
  const marker = spool+'.finalize.json';
  const temporary = marker+'.'+crypto.randomUUID()+'.tmp';
  fs.writeFileSync(temporary, JSON.stringify({projectId,sessionId}), { mode: 0o600 });
  fs.renameSync(temporary, marker);
  fs.writeFileSync(spool+'.close', '', { mode: 0o600 });
} catch { refuse('write-failed'); }
out({ written: true, project_id: projectId, session_id: sessionId });
NODE
exit 0
