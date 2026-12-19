#!/usr/bin/env bash
# Acceptance entry point for readelf/compat.
#
# Contract this file keeps, because scripts/loop-gate.sh depends on it:
#   1. `verify.sh` (no args)            -> exit 0 when the action is good
#   2. `verify.sh --target <dir>`       -> run the same suite against <dir>
#   3. exit 0 only when EVERY check passes; never swallow a failure
#
# The suite is deliberately machine-checkable. Every claim the action makes
# about a binary is asserted here against either a real binary from an
# official image or an independently computed expectation.

set -u
TARGET="$(cd "$(dirname "$0")" && pwd)"
while [ $# -gt 0 ]; do
  case "$1" in
    --target) TARGET="${2:-}"; shift 2 ;;
    *) shift ;;
  esac
done

cd "$TARGET" || { echo "FATAL: target not found: $TARGET" >&2; exit 1; }
rc=0
step() { echo "--- $1"; }
fail() { echo "FAIL: $1" >&2; rc=1; }

step "static: syntax"
for f in src/*.js tests/*.js; do
  node --check "$f" 2>/dev/null || fail "syntax error in $f"
done

step "static: action.yml is valid and complete"
node -e '
const fs = require("fs");
const yaml = fs.readFileSync("action.yml", "utf8");
const need = [
  /^name:/m, /^description:/m, /^inputs:/m, /^runs:/m,
  /^  using: .composite./m, /^\s+binary:/m, /^\s+targets:/m,
];
for (const re of need) {
  if (!re.test(yaml)) { console.error("action.yml missing " + re); process.exit(1); }
}
const inputs = yaml.match(/^  [a-z-]+:$/gm) || [];
if (!inputs.some((l) => l.includes("binary"))) { console.error("no binary input"); process.exit(1); }
' || fail "action.yml structure"

step "static: no secrets in tracked files"
# verify.sh is excluded: it contains the search patterns themselves, so it
# would always match its own rule. In GNU grep the last of --include and
# --exclude wins, so --exclude has to come last.
if grep -rInE 'AKIA[0-9A-Z]{16}|BEGIN [A-Z ]*PRIVATE KEY|ghp_[A-Za-z0-9]{20,}|github_pat_|password[[:space:]]*=[[:space:]]*["'"'"']' \
     --include='*.js' --include='*.json' --include='*.yml' --include='*.yaml' \
     --include='*.sh' --include='*.md' \
     --exclude=verify.sh . ; then
  fail "possible secret in tracked file"
fi

step "static: the matrix ships with the action and is not fetched at runtime"
if [ ! -f data/matrix.json ]; then
  fail "data/matrix.json is missing"
elif grep -rInE 'https?://[^"'"'"' ]*matrix[^"'"'"' ]*\.json' src/ >/dev/null 2>&1; then
  fail "src/ fetches the matrix over the network"
fi

step "acceptance: matrix has 27 measured rows"
node -e '
const m = require("./data/matrix.json");
if (!Array.isArray(m.rows) || m.rows.length !== 27) {
  console.error("expected 27 rows, got " + (m.rows ? m.rows.length : "none"));
  process.exit(1);
}
const ids = m.rows.map((r) => r.id + "-" + r.ver);
if (new Set(ids).size !== 27) { console.error("duplicate row ids"); process.exit(1); }
const musl = m.rows.filter((r) => r.musl).length;
if (musl !== 4) { console.error("expected 4 musl releases, got " + musl); process.exit(1); }
' || fail "matrix shape"

step "acceptance: unit and integration tests"
node --test tests/ >/dev/null 2>&1 || fail "node --test tests/"

step "acceptance: the parser agrees with binutils readelf"
# The action never shells out to readelf. This check exists to prove the
# hand-written parser produces the same answer as the reference tool.
if command -v readelf >/dev/null 2>&1; then
  node --test --test-name-pattern "readelf" tests/elf.test.js >/dev/null 2>&1 \
    || fail "parser disagrees with readelf"
else
  echo "readelf not available, cross-check skipped"
fi

step "acceptance: the CLI answers the three real-world questions"
node -e '
const { execFileSync } = require("child_process");
const path = require("path");
const F = (n) => path.join("tests", "fixtures", n);
function run(args) {
  try {
    return { code: 0, out: execFileSync("node", ["src/cli.js", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }) };
  } catch (e) {
    return { code: e.status, out: e.stdout || "", err: e.stderr || "" };
  }
}
const F24 = F("ubuntu-24.04-ls");

// 1. a binary built on a new release fails an old target
let r = run(["--binary", F24, "--targets", "ubuntu-22.04"]);
if (r.code !== 1) { console.error("expected exit 1 for an incompatible target, got " + r.code); process.exit(1); }

// 2. the same binary passes its own release
r = run(["--binary", F24, "--targets", "ubuntu-24.04"]);
if (r.code !== 0) { console.error("expected exit 0 for a compatible target"); process.exit(1); }

// 3. no targets means report only, never a failure
r = run(["--binary", F24]);
if (r.code !== 0) { console.error("expected exit 0 with no targets, got " + r.code); process.exit(1); }

// 4. the JSON format is machine readable and names the failing target
r = run(["--binary", F24, "--targets", "ubuntu-22.04,ubuntu-24.04", "--format", "json"]);
let parsed;
try { parsed = JSON.parse(r.out); } catch (e) { console.error("json output is not parseable"); process.exit(1); }
if (!Array.isArray(parsed.targets) || parsed.targets.length !== 2) { console.error("json targets missing"); process.exit(1); }
const bad = parsed.targets.find((t) => t.target === "ubuntu-22.04");
const good = parsed.targets.find((t) => t.target === "ubuntu-24.04");
if (!bad || bad.ok !== false) { console.error("ubuntu-22.04 should be failing"); process.exit(1); }
if (!good || good.ok !== true) { console.error("ubuntu-24.04 should be passing"); process.exit(1); }
' || fail "CLI behaviour"

step "acceptance: a GitHub Actions workflow using the action is well formed"
node -e '
const fs = require("fs");
const wf = fs.readFileSync("examples/workflow.yml", "utf8");
const need = [
  /^name:/m, /^on:/m, /^jobs:/m, /runs-on:/m, /uses: readelf\/compat@v1/,
  /binary:/, /targets:/,
];
for (const re of need) {
  if (!re.test(wf)) { console.error("examples/workflow.yml missing " + re); process.exit(1); }
}
' || fail "example workflow"

step "acceptance: the example workflow runs against a real binary"
# Same code path the action uses, driven the way the runner drives it.
node examples/run-example.js >/dev/null 2>&1 || fail "example workflow dry run"

step "acceptance: the README has exactly the two required sections"
node -e '
const fs = require("fs");
const md = fs.readFileSync("README.md", "utf8");
const headings = md.split("\n").filter((l) => /^##\s/.test(l)).map((l) => l.replace(/^##\s*/, "").trim());
if (headings.length !== 2) {
  console.error("README must have exactly 2 sections, found " + headings.length + ": " + JSON.stringify(headings));
  process.exit(1);
}
const install = headings.findIndex((h) => /install|usage/i.test(h));
const waitlist = headings.findIndex((h) => /waitlist|subscribe/i.test(h));
if (install === -1) { console.error("README has no install/usage section"); process.exit(1); }
if (waitlist === -1) { console.error("README has no waitlist section"); process.exit(1); }
if (!/readelf\/compat@v1/.test(md)) { console.error("README does not show the usage line"); process.exit(1); }
' || fail "README structure"

step "acceptance: the waitlist bait exists before the waitlist entry points at it"
# The subscribe link must lead to something that exists. If the form or the
# matrix download is missing, the waitlist entry is a broken promise.
node -e '
const fs = require("fs");
const path = require("path");
const md = fs.readFileSync("README.md", "utf8");

// Every relative link in the README must point at a file that exists.
const links = [...md.matchAll(/\]\(([^)]+)\)/g)].map((m) => m[1]);
for (const link of links) {
  if (/^https?:/.test(link)) continue;
  const rel = link.replace(/^#/, "").split("#")[0];
  if (!rel) continue;
  if (!fs.existsSync(path.join(".", rel))) {
    console.error("README links to a missing file: " + rel);
    process.exit(1);
  }
}

// The waitlist entry must point at the landing page that carries the form,
// and the matrix files it offers must ship with the action.
if (!/https:\/\/readelf\.com\/cheatsheet\//.test(md)) {
  console.error("README has no waitlist link to the cheat sheet page");
  process.exit(1);
}
for (const rel of ["data/matrix.json", "data/matrix.csv"]) {
  if (!fs.existsSync(path.join(".", rel))) { console.error("missing bait file " + rel); process.exit(1); }
}
' || fail "bait readiness"

if [ "$rc" -ne 0 ]; then
  echo "RED" >&2
  exit 1
fi
echo "GREEN"
exit 0
