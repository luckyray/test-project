'use strict';

// readelf/compat - check whether a binary can start on a target distribution.
//
// Runs inside GitHub Actions as a composite action, and standalone on a
// developer machine:
//
//   node src/cli.js --binary dist/myapp --targets ubuntu-22.04,debian-12
//
// Exit codes:
//   0  every requested target can run the binary (or nothing was requested)
//   1  at least one requested target refuses the binary
//   2  usage error: bad input, unreadable file, unknown target
//
// Nothing here reaches the network, needs a token, or calls a paid service.
// The 27-row matrix travels with the action.

const fs = require('fs');
const path = require('path');

const { parseElf, ElfError } = require('./elf');
const { loadMatrix, analyse, resolveTargets, rowId } = require('./compat');

function parseArgs(argv) {
  const opts = {
    binary: '',
    targets: '',
    matrix: '',
    failOnUnsupported: 'true',
    format: 'text',
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const take = () => {
      const v = argv[i + 1];
      if (v === undefined) throw new UsageError(`option ${arg} needs a value`);
      i++;
      return v;
    };
    switch (arg) {
      case '--binary':
        opts.binary = take();
        break;
      case '--targets':
        opts.targets = take();
        break;
      case '--matrix':
        opts.matrix = take();
        break;
      case '--fail-on-unsupported':
        opts.failOnUnsupported = take();
        break;
      case '--format':
        opts.format = take();
        break;
      case '-h':
      case '--help':
        opts.help = true;
        break;
      default:
        if (arg.startsWith('--') && arg.includes('=')) {
          const eq = arg.indexOf('=');
          const key = arg.slice(0, eq);
          const value = arg.slice(eq + 1);
          argv.splice(i, 1, key, value);
          i--;
          break;
        }
        throw new UsageError(`unknown argument: ${arg}`);
    }
  }
  return opts;
}

class UsageError extends Error {}

const HELP = `readelf/compat - check whether a binary can start on a target distribution

Usage:
  node src/cli.js --binary <path> [--targets <id,id,...>] [--matrix <path>]
                  [--fail-on-unsupported true|false] [--format text|json]

Options:
  --binary <path>                ELF file to inspect (required)
  --targets <id,id,...>          target releases, e.g. ubuntu-22.04,debian-12.
                                 Empty means "report only", the check never fails.
  --matrix <path>                override the bundled matrix JSON
  --fail-on-unsupported <bool>   exit 1 when a requested target refuses the binary
  --format <text|json>           output format (default: text)

Exit codes: 0 compatible, 1 incompatible, 2 usage error.`;

function collectInputs(opts, env) {
  return {
    binary: opts.binary || env.COMPAT_BINARY || '',
    targets: opts.targets || env.COMPAT_TARGETS || '',
    matrix: opts.matrix || env.COMPAT_MATRIX || '',
    failOnUnsupported:
      opts.failOnUnsupported || env.COMPAT_FAIL_ON_UNSUPPORTED || 'true',
  };
}

function truthy(value) {
  return /^(1|true|yes|on)$/i.test(String(value).trim());
}

function readBinary(file) {
  let abs;
  try {
    abs = path.resolve(file);
  } catch {
    throw new UsageError(`binary path is not valid: ${file}`);
  }
  let stat;
  try {
    stat = fs.statSync(abs);
  } catch (err) {
    if (err.code === 'ENOENT') {
      throw new UsageError(`binary not found: ${file}`);
    }
    if (err.code === 'EACCES') {
      throw new UsageError(`binary is not readable: ${file}`);
    }
    throw new UsageError(`cannot stat binary ${file}: ${err.message}`);
  }
  if (stat.isDirectory()) {
    throw new UsageError(`binary is a directory, not a file: ${file}`);
  }
  if (!stat.isFile()) {
    throw new UsageError(`binary is not a regular file: ${file}`);
  }
  if (stat.size === 0) {
    throw new UsageError(`binary is empty: ${file}`);
  }
  return fs.readFileSync(abs);
}

function buildReport(result, targetRows, all) {
  const lines = [];
  const req = result.req;
  const gateText = [
    req.glibc ? `GLIBC_${req.glibc}` : null,
    req.cxx ? `GLIBCXX_${req.cxx}` : null,
  ]
    .filter(Boolean)
    .join(' and ');

  if (result.shape === 'static') {
    lines.push(
      `${path.basename(result.file)} is statically linked - no loader, no symbol version requirements. It starts on any ${result.arch} Linux, Alpine included.`
    );
  } else if (result.shape === 'musl') {
    lines.push(
      `${path.basename(result.file)} is dynamically linked against musl (${result.interp}). It starts on musl distributions; glibc hosts have no musl loader.`
    );
  } else {
    lines.push(
      `${path.basename(result.file)} requires ${gateText || 'no glibc symbols'} - ${result.compatible} of ${result.total} measured releases can run it.`
    );
  }

  if (targetRows.length) {
    lines.push('');
    lines.push('Target check:');
    for (const row of targetRows) {
      const verdict = result.verdicts.find((v) => v.id === rowId(row));
      const mark = verdict && verdict.ok ? 'ok  ' : 'FAIL';
      const why = verdict && verdict.ok ? '' : ` (${verdict.reasons.join('; ')})`;
      lines.push(`  ${mark} ${rowId(row)}${why}`);
    }
  }

  if (!all) {
    const ok = result.verdicts.filter((v) => v.ok).length;
    lines.push('');
    lines.push(`${ok} of ${result.total} measured releases can run it.`);
  }

  lines.push('');
  lines.push('Minimum release per distribution:');
  for (const fam of result.families) {
    lines.push(
      `  ${fam.name}: ${fam.any ? `${fam.min} or newer` : 'none - cannot run'}`
    );
  }

  return lines.join('\n');
}

function buildSummary(result, targetRows) {
  const lines = [];
  lines.push('### readelf/compat');
  lines.push('');
  lines.push(`File: \`${result.file}\` (${result.arch})`);
  lines.push('');

  if (result.shape === 'static') {
    lines.push('Statically linked - no loader, no symbol version requirements.');
  } else if (result.shape === 'musl') {
    lines.push(`Dynamically linked against musl (\`${result.interp}\`).`);
  } else {
    const req = result.req;
    lines.push(
      `Requires ${req.glibc ? `\`GLIBC_${req.glibc}\`` : 'no glibc symbols'}${
        req.cxx ? ` and \`GLIBCXX_${req.cxx}\`` : ''
      } - **${result.compatible} of ${result.total}** measured releases can run it.`
    );
  }

  if (targetRows.length) {
    lines.push('');
    lines.push('| Target | Result |');
    lines.push('|---|---|');
    for (const row of targetRows) {
      const verdict = result.verdicts.find((v) => v.id === rowId(row));
      const ok = verdict && verdict.ok;
      const why = ok ? 'ok' : verdict.reasons.join('; ');
      lines.push(`| \`${rowId(row)}\` | ${ok ? 'ok' : '**FAIL**'} - ${why} |`);
    }
  }

  lines.push('');
  lines.push(
    `Measured ${result.matrix.measured} on ${result.matrix.arch}. Matrix rows come from the [glibc-matrix repository](https://github.com/luckyray/glibc-matrix).`
  );
  return lines.join('\n');
}

function main(argv, env, io) {
  const out = io.out || ((s) => process.stdout.write(s));
  const err = io.err || ((s) => process.stderr.write(s));

  let opts;
  try {
    opts = parseArgs(argv);
  } catch (e) {
    err(`error: ${e.message}\n\n${HELP}\n`);
    return 2;
  }
  if (opts.help) {
    out(`${HELP}\n`);
    return 0;
  }

  const input = collectInputs(opts, env);
  if (!input.binary) {
    err(`error: --binary is required\n\n${HELP}\n`);
    return 2;
  }

  let matrix;
  let bytes;
  let info;
  try {
    bytes = readBinary(input.binary);
  } catch (e) {
    err(`error: ${e.message}\n`);
    return 2;
  }

  try {
    info = parseElf(bytes);
  } catch (e) {
    if (e instanceof ElfError) {
      err(`error: ${e.message}\n`);
      return 2;
    }
    throw e;
  }

  try {
    matrix = loadMatrix(input.matrix || undefined);
  } catch (e) {
    err(`error: ${e.message}\n`);
    return 2;
  }

  const { rows: targetRows, unknown, all } = resolveTargets(matrix, input.targets);
  if (unknown.length) {
    err(
      `error: unknown target${unknown.length > 1 ? 's' : ''}: ${unknown.join(', ')}\n` +
        `Known targets: ${matrix.rows.map(rowId).join(', ')}\n`
    );
    return 2;
  }

  const result = analyse(info, matrix);
  result.file = input.binary;
  result.matrix = matrix;

  // Only explicitly requested targets can fail the build. With no targets the
  // action reports the full matrix and stays green.
  const requestedRows = all ? [] : targetRows;
  const failing = requestedRows.filter(
    (row) => !result.verdicts.find((v) => v.id === rowId(row)).ok
  );

  if (opts.format === 'json') {
    out(
      `${JSON.stringify(
        {
          file: input.binary,
          arch: result.arch,
          shape: result.shape,
          required: result.req,
          compatible: result.compatible,
          total: result.total,
          targets: targetRows.map((row) => {
            const v = result.verdicts.find((x) => x.id === rowId(row));
            return { target: rowId(row), ok: v.ok, reasons: v.reasons };
          }),
          all: result.verdicts.map((v) => ({
            target: v.id,
            ok: v.ok,
            reasons: v.reasons,
          })),
        },
        null,
        2
      )}\n`
    );
  } else {
    out(`${buildReport(result, targetRows, all)}\n`);
  }

  // GitHub Actions plumbing: outputs and the job summary.
  const envv = env || process.env;
  if (envv.GITHUB_OUTPUT) {
    const lines = [
      `compatible=${result.verdicts.filter((v) => v.ok).map((v) => v.id).join(',')}`,
      `incompatible=${result.verdicts.filter((v) => !v.ok).map((v) => v.id).join(',')}`,
      `verdict=${failing.length ? 'fail' : 'pass'}`,
      `shape=${result.shape}`,
    ];
    fs.appendFileSync(envv.GITHUB_OUTPUT, `${lines.join('\n')}\n`);
  }
  if (envv.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(envv.GITHUB_STEP_SUMMARY, `${buildSummary(result, targetRows)}\n`);
  }

  if (failing.length && truthy(input.failOnUnsupported)) {
    err(
      `\nerror: ${path.basename(input.binary)} cannot start on ${failing
        .map(rowId)
        .join(', ')}\n`
    );
    return 1;
  }
  return 0;
}

module.exports = { main, parseArgs, buildReport, buildSummary, HELP };

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2), process.env, {});
}
