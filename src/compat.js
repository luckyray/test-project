'use strict';

// Loads the measured 27-row distribution matrix and answers compatibility
// questions about a binary.
//
// The matrix is data, not code: it was measured by running each official
// Docker image and reading the versions out of it. It ships inside this
// action so a CI run needs no network and no external service.

const fs = require('fs');
const path = require('path');
const { satisfies, highest, compareVersions } = require('./version');

const DEFAULT_MATRIX_PATH = path.join(__dirname, '..', 'data', 'matrix.json');

function loadMatrix(matrixPath) {
  const p = matrixPath || DEFAULT_MATRIX_PATH;
  let raw;
  try {
    raw = fs.readFileSync(p, 'utf8');
  } catch (err) {
    throw new Error(`cannot read matrix file ${p}: ${err.message}`);
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch (err) {
    throw new Error(`matrix file ${p} is not valid JSON: ${err.message}`);
  }
  if (!data || !Array.isArray(data.rows) || data.rows.length === 0) {
    throw new Error(`matrix file ${p} has no rows`);
  }
  return data;
}

// Canonical identifier for a matrix row, e.g. "ubuntu-22.04", "debian-12".
// This is the spelling users write in the `targets` input.
function rowId(row) {
  return `${row.id}-${row.ver}`;
}

function findRow(matrix, wanted) {
  const needle = String(wanted).trim().toLowerCase();
  return (
    matrix.rows.find((r) => rowId(r).toLowerCase() === needle) ||
    matrix.rows.find((r) => `${r.name} ${r.ver}`.toLowerCase() === needle) ||
    matrix.rows.find((r) => String(r.name).toLowerCase() === needle) ||
    null
  );
}

// Split the version needs into the three families that matter.
function classifyNeeds(needs) {
  const glibc = [];
  const cxx = [];
  const cxxabi = [];
  const other = [];
  for (const raw of needs || []) {
    const n = String(raw);
    if (n.startsWith('GLIBC_')) {
      if (n !== 'GLIBC_PRIVATE') glibc.push(n.slice('GLIBC_'.length));
    } else if (n.startsWith('GLIBCXX_')) {
      cxx.push(n.slice('GLIBCXX_'.length));
    } else if (n.startsWith('CXXABI_')) {
      cxxabi.push(n.slice('CXXABI_'.length));
    } else {
      other.push(n);
    }
  }
  return {
    glibc: highest(glibc),
    cxx: highest(cxx),
    cxxabi: highest(cxxabi),
    other,
  };
}

// Three shapes of binary, three different verdicts. This distinction is the
// core of the checker:
//   static       - no loader at all -> runs everywhere, Alpine included
//   musl-linked  - loader present but no glibc symbols -> musl hosts only
//   glibc-linked - the normal case, checked against two independent gates
function classify(info) {
  const req = classifyNeeds(info.needs);
  const hasInterp = Boolean(info.interp);
  const muslInterp = hasInterp && /musl/i.test(info.interp);

  // No loader and no version requirements: nothing to satisfy, runs anywhere.
  if (!hasInterp && !req.glibc && !req.cxx) {
    return { shape: 'static', req, muslInterp: false };
  }
  // A musl loader is decisive on its own: the binary needs a musl host.
  if (muslInterp) {
    return { shape: 'musl', req, muslInterp: true };
  }
  // A loader that is not musl but no glibc symbols at all: still a glibc host
  // requirement, because the loader itself is the glibc one.
  if (hasInterp && !req.glibc && !req.cxx) {
    return { shape: 'glibc', req, muslInterp: false };
  }
  return { shape: 'glibc', req, muslInterp };
}

// Judge one matrix row against one binary.
function judgeRow(row, classified) {
  const reasons = [];

  if (classified.shape === 'static') {
    return { ok: true, reasons: ['static binary, no version requirements'] };
  }
  if (classified.shape === 'musl') {
    if (row.musl) return { ok: true, reasons: ['musl build'] };
    return { ok: false, reasons: ['builds against musl, no musl loader here'] };
  }

  let ok = true;
  if (row.musl) {
    ok = false;
    reasons.push('ships musl, not glibc');
  } else if (classified.req.glibc && !satisfies(row.glibc, classified.req.glibc)) {
    ok = false;
    reasons.push(`glibc ${row.glibc} < required ${classified.req.glibc}`);
  }

  if (ok && classified.req.cxx) {
    if (!row.cxx) {
      ok = false;
      reasons.push('no libstdc++');
    } else if (!satisfies(row.cxx, classified.req.cxx)) {
      ok = false;
      reasons.push(`GLIBCXX ${row.cxx} < required ${classified.req.cxx}`);
    }
  }

  return { ok, reasons };
}

// Full analysis of one binary against the whole matrix.
function analyse(info, matrix) {
  const classified = classify(info);
  const verdicts = matrix.rows.map((row) => {
    const verdict = judgeRow(row, classified);
    return { row, id: rowId(row), ok: verdict.ok, reasons: verdict.reasons };
  });

  // Oldest release per distribution family that still works.
  const families = new Map();
  for (const v of verdicts) {
    const name = v.row.name;
    if (!families.has(name)) families.set(name, { name, min: null, any: false });
    const fam = families.get(name);
    if (v.ok) {
      fam.any = true;
      if (fam.min === null || compareVersions(v.row.ver, fam.min) < 0) {
        fam.min = v.row.ver;
      }
    }
  }

  return {
    arch: info.arch,
    is64: info.is64,
    shape: classified.shape,
    interp: info.interp,
    req: classified.req,
    needsCount: (info.needs || []).length,
    other: classified.req.other,
    verdicts,
    compatible: verdicts.filter((v) => v.ok).length,
    total: verdicts.length,
    families: [...families.values()].sort(
      (a, b) => (b.any ? 1 : 0) - (a.any ? 1 : 0) || a.name.localeCompare(b.name)
    ),
  };
}

// Resolve the `targets` input into matrix rows.
// Accepted spellings: "ubuntu-22.04", "Ubuntu 22.04", "debian-12".
function resolveTargets(matrix, targets) {
  const list = String(targets || '')
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean);

  if (list.length === 0) return { rows: matrix.rows, unknown: [], all: true };

  const rows = [];
  const unknown = [];
  const seen = new Set();
  for (const t of list) {
    const row = findRow(matrix, t);
    if (!row) {
      unknown.push(t);
      continue;
    }
    // The same target twice must not produce two report lines.
    const key = rowId(row).toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    rows.push(row);
  }
  return { rows, unknown, all: false };
}

module.exports = {
  DEFAULT_MATRIX_PATH,
  loadMatrix,
  rowId,
  findRow,
  classifyNeeds,
  classify,
  judgeRow,
  analyse,
  resolveTargets,
};
