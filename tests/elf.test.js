'use strict';

// Cross-validate the built-in ELF parser against binutils readelf(1).
//
// The parser was written from the file format, not from readelf's output, so
// the two must agree independently. This test is the reason the action can be
// trusted: if readelf says a binary needs GLIBC_2.38 and we say it needs
// GLIBC_2.34, the checker would pass a binary that fails in production.
//
// readelf is optional: when it is missing the test reports SKIP instead of
// failing, because the action itself never shells out to it.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const { parseElf } = require('../src/elf');

const FIXTURES = path.join(__dirname, 'fixtures');

function haveReadelf() {
  try {
    execFileSync('readelf', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

// The set of symbol versions readelf reports as *needed*.
//
// readelf prints both a "Version needs" and a "Version definition" section.
// Only "needs" is what the loader checks at startup, so only that section is
// the ground truth here. Using the definition section as well is a classic
// mistake: it makes a library look like it requires versions it merely
// provides.
function readelfNeeds(file) {
  const out = execFileSync('readelf', ['-V', file], { encoding: 'utf8', maxBuffer: 8 << 20 });
  const start = out.indexOf("Version needs section '.gnu.version_r'");
  if (start === -1) return [];
  const names = new Set();
  for (const line of out.slice(start).split('\n')) {
    const m = line.match(/^\s*0x[0-9a-f]+:\s+Name:\s+(\S+)/);
    if (m) names.add(m[1]);
  }
  return [...names].sort();
}

const FIXTURE_LIST = [
  'ubuntu-24.04-ls',
  'ubuntu-22.04-ls',
  'debian-12-ls',
  'centos-7-ls',
  'alpine-3.20-ls',
];

test('parser agrees with readelf on every fixture', { skip: !haveReadelf() }, () => {
  for (const name of FIXTURE_LIST) {
    const file = path.join(FIXTURES, name);
    assert.ok(fs.existsSync(file), `missing fixture ${name}`);

    const info = parseElf(fs.readFileSync(file));
    const mine = [...new Set(info.needs)].sort();
    const theirs = readelfNeeds(file);
    assert.deepStrictEqual(mine, theirs, `version needs differ for ${name}`);
  }
});

test('parser reports the expected shape for each fixture', () => {
  const alpine = parseElf(fs.readFileSync(path.join(FIXTURES, 'alpine-3.20-ls')));
  assert.match(String(alpine.interp), /musl/i, 'alpine binary must report a musl interpreter');

  const ubuntu = parseElf(fs.readFileSync(path.join(FIXTURES, 'ubuntu-24.04-ls')));
  assert.match(String(ubuntu.interp), /ld-linux|ld\.so/i, 'glibc binary must report a glibc interpreter');
  assert.ok(ubuntu.needs.some((n) => n.startsWith('GLIBC_')), 'glibc binary must require GLIBC_ symbols');
});
