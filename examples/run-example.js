'use strict';

// Dry run of examples/workflow.yml, without a GitHub runner.
//
// The point is to prove the example workflow is not decoration: it drives the
// same entry point the action uses, with the same inputs, and asserts the
// outcome a CI job would see.
//
//   node examples/run-example.js
//
// Exits 0 when the example behaves as the workflow expects, 1 otherwise.

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'src', 'cli.js');
const FIXTURES = path.join(ROOT, 'tests', 'fixtures');

// The inputs examples/workflow.yml passes to the action.
const WORKFLOW_INPUTS = {
  binary: path.join(FIXTURES, 'ubuntu-24.04-ls'),
  targets: 'ubuntu-22.04,debian-12',
};

function runAction(inputs) {
  const args = [
    CLI,
    '--binary',
    inputs.binary,
    '--targets',
    inputs.targets,
    '--fail-on-unsupported',
    'true',
  ];
  try {
    return { code: 0, stdout: execFileSync('node', args, { encoding: 'utf8' }) };
  } catch (err) {
    return {
      code: err.status === undefined ? -1 : err.status,
      stdout: err.stdout || '',
      stderr: err.stderr || '',
    };
  }
}

function check(label, condition, detail) {
  if (condition) {
    console.log(`ok   ${label}`);
    return true;
  }
  console.error(`FAIL ${label}${detail ? ` - ${detail}` : ''}`);
  return false;
}

let ok = true;

// The workflow file must exist and must still use the action.
const wfPath = path.join(ROOT, 'examples', 'workflow.yml');
ok = check('examples/workflow.yml exists', fs.existsSync(wfPath)) && ok;
if (fs.existsSync(wfPath)) {
  const wf = fs.readFileSync(wfPath, 'utf8');
  ok = check('workflow uses readelf/compat@v1', /uses: readelf\/compat@v1/.test(wf)) && ok;
  ok = check('workflow passes binary and targets', /binary:/.test(wf) && /targets:/.test(wf)) && ok;
}

// The example as written: a binary that needs glibc 2.38 must NOT pass on
// ubuntu-22.04 (glibc 2.35). This is the failure the action exists to catch.
const failing = runAction(WORKFLOW_INPUTS);
ok = check(
  'the example binary fails on ubuntu-22.04 as the workflow expects',
  failing.code === 1,
  `exit code was ${failing.code}`
) && ok;
ok = check(
  'the failure names the offending target',
  /ubuntu-22\.04/.test(failing.stderr || ''),
  failing.stderr
) && ok;

// A binary that satisfies both targets must pass.
const passing = runAction({
  binary: path.join(FIXTURES, 'debian-12-ls'),
  targets: 'ubuntu-22.04,debian-12',
});
ok = check(
  'a binary that satisfies every target passes',
  passing.code === 0,
  `exit code was ${passing.code}: ${passing.stderr || ''}`
) && ok;

// The same binary against a target it cannot satisfy must fail.
const mixed = runAction({
  binary: path.join(FIXTURES, 'debian-12-ls'),
  targets: 'ubuntu-22.04,debian-12,ubuntu-16.04',
});
ok = check(
  'one bad target among good ones still fails the job',
  mixed.code === 1,
  `exit code was ${mixed.code}`
) && ok;

if (!ok) {
  console.error('example workflow dry run FAILED');
  process.exit(1);
}
console.log('example workflow dry run passed');
process.exit(0);
