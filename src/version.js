'use strict';

// Numeric comparison of dotted version strings.
//
// The comparison must be numeric per component, not lexicographic:
// "3.4.30" is newer than "3.4.9", but as strings "3.4.30" < "3.4.9".
// Getting this wrong silently passes binaries that should fail, which is the
// one thing a compatibility checker must never do.

function parseVersion(value) {
  if (value === null || value === undefined || value === '') return null;
  const parts = String(value).split('.').map((part) => {
    const n = Number.parseInt(part, 10);
    return Number.isFinite(n) ? n : 0;
  });
  return parts;
}

// Returns <0, 0 or >0 like a comparator.
function compareVersions(a, b) {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (pa === null && pb === null) return 0;
  if (pa === null) return -1;
  if (pb === null) return 1;
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const x = pa[i] || 0;
    const y = pb[i] || 0;
    if (x !== y) return x - y;
  }
  return 0;
}

// True when the target version is at least as new as the required one.
function satisfies(target, required) {
  if (!required) return true;
  if (!target) return false;
  return compareVersions(target, required) >= 0;
}

// Highest version in a list, or null for an empty list.
function highest(versions) {
  let best = null;
  for (const v of versions) {
    if (v === null || v === undefined || v === '') continue;
    if (best === null || compareVersions(v, best) > 0) best = v;
  }
  return best;
}

module.exports = { parseVersion, compareVersions, satisfies, highest };
