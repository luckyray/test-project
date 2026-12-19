'use strict';

// Acceptance tests for the compatibility decision logic.
//
// The four classes the skill asks for are all present here:
//   happy path   - a known binary against known targets
//   boundary     - exact version equality, empty inputs, duplicates, unicode
//   error path   - bad input, missing file, wrong file type
//   idempotency  - the same input twice gives the same answer

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const { parseElf } = require('../src/elf');
const {
  loadMatrix,
  analyse,
  resolveTargets,
  classify,
  judgeRow,
  rowId,
} = require('../src/compat');
const { compareVersions, satisfies, highest } = require('../src/version');

const FIXTURES = path.join(__dirname, 'fixtures');
const MATRIX = loadMatrix();

function fixture(name) {
  return parseElf(fs.readFileSync(path.join(FIXTURES, name)));
}

function runCli(args, env) {
  const result = { code: 0, stdout: '', stderr: '' };
  const opts = { encoding: 'utf8', env: { ...process.env, ...(env || {}) } };
  try {
    result.stdout = execFileSync('node', [path.join(__dirname, '..', 'src', 'cli.js'), ...args], opts);
  } catch (err) {
    result.code = err.status === undefined ? -1 : err.status;
    result.stdout = err.stdout || '';
    result.stderr = err.stderr || '';
  }
  return result;
}

// ---------------------------------------------------------------- happy path

test('happy path: ubuntu 24.04 /bin/ls runs on the releases that ship glibc >= 2.38', () => {
  const result = analyse(fixture('ubuntu-24.04-ls'), MATRIX);
  assert.strictEqual(result.shape, 'glibc');
  assert.strictEqual(result.req.glibc, '2.38');
  assert.strictEqual(result.req.cxx, null);

  const ok = result.verdicts.filter((v) => v.ok).map((v) => v.id);
  assert.ok(ok.includes('ubuntu-24.04'), 'must run on its own release');
  assert.ok(ok.includes('ubuntu-25.04'));
  assert.ok(ok.includes('debian-13'));
  assert.ok(ok.includes('fedora-42'));
  assert.ok(ok.includes('arch-rolling'));
  assert.ok(!ok.includes('ubuntu-22.04'), 'glibc 2.35 cannot satisfy GLIBC_2.38');
  assert.ok(!ok.includes('centos-7'), 'glibc 2.17 cannot satisfy GLIBC_2.38');
  assert.ok(!ok.includes('alpine-3.20'), 'Alpine ships musl, not glibc');
  assert.strictEqual(result.compatible + result.verdicts.filter((v) => !v.ok).length, 27);
});

test('happy path: centos 7 /bin/ls runs everywhere except musl-only releases', () => {
  const result = analyse(fixture('centos-7-ls'), MATRIX);
  // CentOS 7 ships glibc 2.17. Note the version comparison must be numeric:
  // "GLIBC_2.17" is newer than "GLIBC_2.4" even though "2.4" sorts later
  // as a string.
  assert.strictEqual(result.req.glibc, '2.17');
  const ok = result.verdicts.filter((v) => v.ok);
  assert.strictEqual(ok.length, 23, '27 rows minus the 4 musl releases');
  assert.ok(ok.every((v) => !v.row.musl));
  assert.ok(ok.some((v) => v.id === 'ubuntu-16.04'), 'glibc 2.23 >= 2.17');
  assert.ok(ok.some((v) => v.id === 'centos-7'), 'its own release');
});

test('happy path: debian 12 /bin/ls needs glibc 2.34', () => {
  const result = analyse(fixture('debian-12-ls'), MATRIX);
  assert.strictEqual(result.req.glibc, '2.34');
  const ubuntu2204 = result.verdicts.find((v) => v.id === 'ubuntu-22.04');
  assert.strictEqual(ubuntu2204.ok, true, 'glibc 2.35 >= 2.34');
  const ubuntu2004 = result.verdicts.find((v) => v.id === 'ubuntu-20.04');
  assert.strictEqual(ubuntu2004.ok, false, 'glibc 2.31 < 2.34');
});

test('happy path: an alpine binary is musl-shaped and only runs on alpine', () => {
  const result = analyse(fixture('alpine-3.20-ls'), MATRIX);
  assert.strictEqual(result.shape, 'musl');
  const ok = result.verdicts.filter((v) => v.ok).map((v) => v.id);
  assert.deepStrictEqual(ok.sort(), [
    'alpine-3.16',
    'alpine-3.18',
    'alpine-3.20',
    'alpine-3.22',
  ]);
});

test('happy path: cli exits 0 when every requested target can run the binary', () => {
  const res = runCli([
    '--binary',
    path.join(FIXTURES, 'ubuntu-24.04-ls'),
    '--targets',
    'ubuntu-24.04,debian-13',
  ]);
  assert.strictEqual(res.code, 0, res.stderr);
  assert.match(res.stdout, /ubuntu-24\.04/);
  assert.match(res.stdout, /debian-13/);
});

test('happy path: cli exits 1 when a requested target refuses the binary', () => {
  const res = runCli([
    '--binary',
    path.join(FIXTURES, 'ubuntu-24.04-ls'),
    '--targets',
    'ubuntu-22.04',
  ]);
  assert.strictEqual(res.code, 1);
  assert.match(res.stderr, /cannot start on ubuntu-22\.04/);
});

test('happy path: cli writes outputs and a job summary', () => {
  const fsSync = require('fs');
  const os = require('os');
  const dir = fsSync.mkdtempSync(path.join(os.tmpdir(), 'compat-'));
  const outFile = path.join(dir, 'out.txt');
  const sumFile = path.join(dir, 'sum.md');
  fsSync.writeFileSync(outFile, '');
  fsSync.writeFileSync(sumFile, '');
  const res = runCli(
    [
      '--binary',
      path.join(FIXTURES, 'ubuntu-24.04-ls'),
      '--targets',
      'ubuntu-24.04',
    ],
    { GITHUB_OUTPUT: outFile, GITHUB_STEP_SUMMARY: sumFile }
  );
  assert.strictEqual(res.code, 0, res.stderr);
  const outputs = fsSync.readFileSync(outFile, 'utf8');
  assert.match(outputs, /^verdict=pass$/m);
  assert.match(outputs, /^shape=glibc$/m);
  assert.match(outputs, /^compatible=.*ubuntu-24\.04/m);
  const summary = fsSync.readFileSync(sumFile, 'utf8');
  assert.match(summary, /readelf\/compat/);
  assert.match(summary, /ubuntu-24\.04/);
  fsSync.rmSync(dir, { recursive: true, force: true });
});

// ------------------------------------------------------------------ boundary

test('boundary: a release with exactly the required version passes', () => {
  const row = MATRIX.rows.find((r) => r.id === 'debian' && r.ver === '12');
  assert.strictEqual(row.glibc, '2.36');
  const classified = { shape: 'glibc', req: { glibc: '2.36', cxx: null }, muslInterp: false };
  assert.strictEqual(judgeRow(row, classified).ok, true);
});

test('boundary: a release one patch below the required version fails', () => {
  const row = MATRIX.rows.find((r) => r.id === 'debian' && r.ver === '12');
  const classified = { shape: 'glibc', req: { glibc: '2.37', cxx: null }, muslInterp: false };
  const verdict = judgeRow(row, classified);
  assert.strictEqual(verdict.ok, false);
  assert.match(verdict.reasons.join(' '), /glibc 2\.36 < required 2\.37/);
});

test('boundary: version comparison is numeric, not lexicographic', () => {
  // The bug this prevents: "3.4.30" < "3.4.9" as strings, which would let a
  // binary needing GLIBCXX_3.4.30 pass on a host that only has 3.4.29.
  assert.ok(compareVersions('3.4.30', '3.4.9') > 0);
  assert.ok(compareVersions('2.38', '2.4') > 0);
  assert.ok(compareVersions('2.9', '2.10') < 0);
  assert.strictEqual(compareVersions('2.36', '2.36'), 0);
  assert.strictEqual(satisfies('2.36', '2.36'), true);
  assert.strictEqual(satisfies('2.35', '2.36'), false);
  assert.strictEqual(satisfies(null, '2.36'), false);
  assert.strictEqual(highest(['2.4', '2.38', '2.9']), '2.38');
  assert.strictEqual(highest([]), null);
});

test('boundary: empty targets list means report only and never fails', () => {
  const res = runCli(['--binary', path.join(FIXTURES, 'ubuntu-24.04-ls')]);
  assert.strictEqual(res.code, 0, res.stderr);
  assert.match(res.stdout, /27 measured releases/);
});

test('boundary: duplicate targets are accepted and do not change the verdict', () => {
  const once = runCli([
    '--binary',
    path.join(FIXTURES, 'ubuntu-24.04-ls'),
    '--targets',
    'ubuntu-24.04',
  ]);
  const twice = runCli([
    '--binary',
    path.join(FIXTURES, 'ubuntu-24.04-ls'),
    '--targets',
    'ubuntu-24.04,ubuntu-24.04',
  ]);
  assert.strictEqual(once.code, 0);
  assert.strictEqual(twice.code, 0);
  assert.strictEqual(
    (once.stdout.match(/ubuntu-24\.04/g) || []).length,
    (twice.stdout.match(/ubuntu-24\.04/g) || []).length
  );
});

test('boundary: target names are accepted in several spellings', () => {
  const { rows } = resolveTargets(MATRIX, 'ubuntu-22.04');
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rowId(rows[0]), 'ubuntu-22.04');

  const spaced = resolveTargets(MATRIX, 'Ubuntu 22.04');
  assert.strictEqual(rowId(spaced.rows[0]), 'ubuntu-22.04');

  const upper = resolveTargets(MATRIX, 'UBUNTU-22.04');
  assert.strictEqual(rowId(upper.rows[0]), 'ubuntu-22.04');
});

test('boundary: unicode and whitespace in a target list are handled', () => {
  const { rows, unknown } = resolveTargets(MATRIX, ' ubuntu-24.04 , 日本語 ');
  assert.strictEqual(unknown.length, 1, 'the unknown entry must be reported, not silently dropped');
  assert.strictEqual(rows.length, 1);
});

test('boundary: every matrix row is reachable by its canonical id', () => {
  const { rows, unknown } = resolveTargets(
    MATRIX,
    MATRIX.rows.map(rowId).join(',')
  );
  assert.strictEqual(unknown.length, 0);
  assert.strictEqual(rows.length, 27);
});

test('boundary: the matrix has exactly 27 rows and no duplicate ids', () => {
  assert.strictEqual(MATRIX.rows.length, 27);
  const ids = MATRIX.rows.map(rowId);
  assert.strictEqual(new Set(ids).size, 27);
  assert.strictEqual(MATRIX.rows.filter((r) => r.musl).length, 4, '4 musl releases');
  assert.strictEqual(MATRIX.rows.filter((r) => !r.glibc && !r.musl).length, 0);
});

// ----------------------------------------------------------------- error path

test('error path: a missing binary is reported with a specific message', () => {
  const res = runCli(['--binary', '/nonexistent/definitely-not-here']);
  assert.strictEqual(res.code, 2);
  assert.match(res.stderr, /binary not found/);
});

test('error path: a non-ELF file is reported with a specific message', () => {
  const fsSync = require('fs');
  const os = require('os');
  const dir = fsSync.mkdtempSync(path.join(os.tmpdir(), 'compat-'));
  const file = path.join(dir, 'notanelf.txt');
  fsSync.writeFileSync(file, 'this is a text file, not an ELF binary\n');
  const res = runCli(['--binary', file]);
  assert.strictEqual(res.code, 2);
  assert.match(res.stderr, /not an ELF file/);
  fsSync.rmSync(dir, { recursive: true, force: true });
});

test('error path: an empty file is reported with a specific message', () => {
  const fsSync = require('fs');
  const os = require('os');
  const dir = fsSync.mkdtempSync(path.join(os.tmpdir(), 'compat-'));
  const file = path.join(dir, 'empty');
  fsSync.writeFileSync(file, '');
  const res = runCli(['--binary', file]);
  assert.strictEqual(res.code, 2);
  assert.match(res.stderr, /binary is empty/);
});

test('error path: a directory instead of a file is reported with a specific message', () => {
  const res = runCli(['--binary', FIXTURES]);
  assert.strictEqual(res.code, 2);
  assert.match(res.stderr, /directory/);
});

test('error path: an unknown target is rejected and the known ones are listed', () => {
  const res = runCli([
    '--binary',
    path.join(FIXTURES, 'ubuntu-24.04-ls'),
    '--targets',
    'ubuntu-22.04,solaris-11',
  ]);
  assert.strictEqual(res.code, 2);
  assert.match(res.stderr, /unknown target.*solaris-11/);
  assert.match(res.stderr, /Known targets:/);
});

test('error path: a missing --binary is reported and prints usage', () => {
  const res = runCli([]);
  assert.strictEqual(res.code, 2);
  assert.match(res.stderr, /--binary is required/);
  assert.match(res.stderr, /Usage:/);
});

test('error path: an unknown flag is reported', () => {
  const res = runCli(['--binary', path.join(FIXTURES, 'ubuntu-24.04-ls'), '--wat']);
  assert.strictEqual(res.code, 2);
  assert.match(res.stderr, /unknown argument/);
});

test('error path: a broken matrix file is reported with a specific message', () => {
  const fsSync = require('fs');
  const os = require('os');
  const dir = fsSync.mkdtempSync(path.join(os.tmpdir(), 'compat-'));
  const broken = path.join(dir, 'broken.json');
  fsSync.writeFileSync(broken, '{ not json');
  const res = runCli([
    '--binary',
    path.join(FIXTURES, 'ubuntu-24.04-ls'),
    '--matrix',
    broken,
  ]);
  assert.strictEqual(res.code, 2);
  assert.match(res.stderr, /not valid JSON/);
  fsSync.rmSync(dir, { recursive: true, force: true });
});

// ------------------------------------------------------------- idempotency

test('idempotency: running the check twice gives the same answer', () => {
  const args = [
    '--binary',
    path.join(FIXTURES, 'ubuntu-24.04-ls'),
    '--targets',
    'ubuntu-24.04,debian-13,ubuntu-22.04',
  ];
  const first = runCli(args);
  const second = runCli(args);
  assert.strictEqual(first.code, second.code);
  assert.strictEqual(first.stdout, second.stdout);
  assert.strictEqual(first.stderr, second.stderr);
});

test('idempotency: the analysis does not mutate the matrix', () => {
  const before = JSON.stringify(MATRIX);
  analyse(fixture('ubuntu-24.04-ls'), MATRIX);
  analyse(fixture('alpine-3.20-ls'), MATRIX);
  assert.strictEqual(JSON.stringify(MATRIX), before);
});

test('idempotency: the check is read-only on the binary it inspects', () => {
  const file = path.join(FIXTURES, 'ubuntu-24.04-ls');
  const before = fs.statSync(file);
  const digestBefore = require('crypto')
    .createHash('sha256')
    .update(fs.readFileSync(file))
    .digest('hex');
  runCli(['--binary', file, '--targets', 'ubuntu-24.04']);
  const digestAfter = require('crypto')
    .createHash('sha256')
    .update(fs.readFileSync(file))
    .digest('hex');
  assert.strictEqual(digestBefore, digestAfter);
  assert.strictEqual(fs.statSync(file).size, before.size);
});

// --------------------------------------------------------------- shape logic

test('shape: a static binary has no loader and no version needs', () => {
  const classified = classify({
    interp: null,
    needs: [],
  });
  assert.strictEqual(classified.shape, 'static');
  const verdict = judgeRow(MATRIX.rows.find((r) => r.id === 'alpine'), classified);
  assert.strictEqual(verdict.ok, true, 'a static binary runs on Alpine too');
});

test('shape: a musl loader decides the shape on its own', () => {
  const classified = classify({
    interp: '/lib/ld-musl-x86_64.so.1',
    needs: ['LIBC_1.2'],
  });
  assert.strictEqual(classified.shape, 'musl');
});

test('shape: GLIBC_PRIVATE is not treated as a version requirement', () => {
  const classified = classify({
    interp: '/lib64/ld-linux-x86-64.so.2',
    needs: ['GLIBC_PRIVATE', 'GLIBC_2.4'],
  });
  assert.strictEqual(classified.req.glibc, '2.4');
});

test('shape: the C++ gate is independent of the glibc gate', () => {
  // Rocky 9 ships glibc 2.34 but only GLIBCXX 3.4.29: a binary needing
  // GLIBCXX 3.4.30 passes the glibc gate and still fails.
  const row = MATRIX.rows.find((r) => r.id === 'rocky' && r.ver === '9');
  assert.strictEqual(row.glibc, '2.34');
  assert.strictEqual(row.cxx, '3.4.29');
  const classified = {
    shape: 'glibc',
    req: { glibc: '2.34', cxx: '3.4.30' },
    muslInterp: false,
  };
  const verdict = judgeRow(row, classified);
  assert.strictEqual(verdict.ok, false);
  assert.match(verdict.reasons.join(' '), /GLIBCXX 3\.4\.29 < required 3\.4\.30/);
});
