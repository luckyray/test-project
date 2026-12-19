'use strict';

// Regenerates data/matrix.json and data/matrix.csv from data/rows.jsonl.
//
// The matrix is data, and data must not be retyped by hand: a table typed
// twice drifts, and a drifted matrix makes the action confidently wrong. The
// raw rows come from the published glibc-matrix repository, one JSON object
// per measured release.
//
//   node scripts/build-matrix.mjs           # write the files
//   node scripts/build-matrix.mjs --check   # fail if the files are stale
//
// --check is what CI runs. It proves the shipped matrix still matches the
// raw measurements it claims to come from.

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const RAW = path.join(ROOT, 'data', 'rows.jsonl');
const JSON_OUT = path.join(ROOT, 'data', 'matrix.json');
const CSV_OUT = path.join(ROOT, 'data', 'matrix.csv');

// Row order and the display name per family. This is the only hand-written
// part: the version numbers themselves all come from the raw rows.
const FAMILIES = [
  { id: 'ubuntu', name: 'Ubuntu' },
  { id: 'debian', name: 'Debian' },
  { id: 'alpine', name: 'Alpine' },
  { id: 'centos', name: 'CentOS' },
  { id: 'rocky', name: 'Rocky Linux' },
  { id: 'almalinux', name: 'AlmaLinux' },
  { id: 'fedora', name: 'Fedora' },
  { id: 'amzn', name: 'Amazon Linux' },
  { id: 'opensuse-leap', name: 'openSUSE Leap' },
  { id: 'arch', name: 'Arch Linux' },
];

// The raw rows carry the exact point release that was measured
// ("3.16.9", "8.9", "20261108.0.623074"). The published matrix names the
// release ("3.16", "8", "rolling") so the ids stay stable when a point
// release changes.
//
// The image tag is the authority here: "almalinux:8" is release 8 even
// though the measured row says "9.8", and "archlinux:latest" is rolling.
// No version is invented here, only read off the tag.
function displayVersion(row) {
  const image = String(row.image || '');
  const tag = image.includes(':') ? image.slice(image.indexOf(':') + 1) : '';
  if (row.id === 'arch') return 'rolling';
  if (row.id === 'opensuse-leap') return tag || row.version;
  if (row.id === 'alpine') return tag || row.version;
  if (row.id === 'rocky' || row.id === 'almalinux') {
    // rockylinux:8 / almalinux:9 - the tag is the release number.
    return tag || row.version;
  }
  return row.version;
}

// Releases sort numerically, but "rolling" is newer than every numbered
// release, so it sorts last.
function versionKey(ver) {
  if (ver === 'rolling') return [1, 0, 0];
  return [0, ...ver.split('.').map((p) => Number.parseInt(p, 10) || 0)];
}

function compareVersions(a, b) {
  const ka = versionKey(a);
  const kb = versionKey(b);
  for (let i = 0; i < Math.max(ka.length, kb.length); i++) {
    const x = ka[i] || 0;
    const y = kb[i] || 0;
    if (x !== y) return x - y;
  }
  return 0;
}

function build() {
  const raw = fs
    .readFileSync(RAW, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line));

  if (raw.length !== 27) {
    throw new Error(`expected 27 raw rows, found ${raw.length}`);
  }

  const rows = [];
  for (const family of FAMILIES) {
    const ofFamily = raw.filter((r) => r.id === family.id);
    if (ofFamily.length === 0) {
      throw new Error(`no raw rows for family ${family.id}`);
    }
    ofFamily.sort((a, b) =>
      compareVersions(displayVersion(a), displayVersion(b))
    );
    for (const r of ofFamily) {
      rows.push({
        name: family.name,
        ver: displayVersion(r),
        id: r.id,
        glibc: r.glibc || null,
        musl: r.musl || null,
        cxx: (r.libstdcxx_max || '').replace(/^GLIBCXX_/, '') || null,
      });
    }
  }

  const matrix = {
    measured: '2026-11-14',
    arch: 'x86_64',
    source: 'https://github.com/luckyray/glibc-matrix',
    method:
      'each row read out of the official Docker image: `ldd --version` for glibc, the musl loader version for Alpine, the highest GLIBCXX_* symbol version inside libstdc++.so.6 for the C++ gate',
    rows,
  };

  const csv = [
    'id,version,distribution,glibc,musl,glibcxx',
    ...rows.map((r) =>
      [
        r.id,
        r.ver,
        `"${r.name} ${r.ver}"`,
        r.glibc || '',
        r.musl || '',
        r.cxx || '',
      ].join(',')
    ),
  ].join('\n');

  return { matrix, csv: `${csv}\n` };
}

function main() {
  const check = process.argv.includes('--check');
  const { matrix, csv } = build();
  const jsonText = `${JSON.stringify(matrix, null, 2)}\n`;

  if (check) {
    const problems = [];
    for (const [file, expected] of [
      [JSON_OUT, jsonText],
      [CSV_OUT, csv],
    ]) {
      let actual = null;
      try {
        actual = fs.readFileSync(file, 'utf8');
      } catch {
        problems.push(`${path.relative(ROOT, file)} is missing`);
        continue;
      }
      if (actual !== expected) {
        problems.push(`${path.relative(ROOT, file)} is out of date`);
      }
    }
    if (problems.length) {
      console.error(`matrix is stale: ${problems.join('; ')}`);
      console.error('run: node scripts/build-matrix.mjs');
      process.exit(1);
    }
    console.log('matrix is in sync with data/rows.jsonl');
    return;
  }

  fs.writeFileSync(JSON_OUT, jsonText);
  fs.writeFileSync(CSV_OUT, csv);
  console.log(`wrote ${path.relative(ROOT, JSON_OUT)} and ${path.relative(ROOT, CSV_OUT)}`);
}

if (require.main === module) {
  main();
}

module.exports = { build, displayVersion };
