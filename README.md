# readelf/compat

Check whether a Linux binary can start on a target distribution - in CI, before
your users find out.

Every one of the 27 releases below was measured inside its official Docker
image. The action reads the symbol versions your binary requires and compares
them against those measurements, so the build fails while the fix is still
cheap.

## Install

Add one step to any workflow:

```yaml
name: compat
on: [push]
jobs:
  compat:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: readelf/compat@v1
        with:
          binary: dist/myapp                 # the file to check
          targets: ubuntu-22.04,debian-12    # releases it must start on
```

`targets` is the list of releases the binary has to start on. It fails the
build when any of them refuses it. Leave it empty and the action only reports:

```yaml
      - uses: readelf/compat@v1
        with:
          binary: dist/myapp
```

| Input | Required | Meaning |
|---|---|---|
| `binary` | yes | Path to the ELF file to check. |
| `targets` | no | Comma-separated releases that must run it, e.g. `ubuntu-22.04,debian-12`. Empty means report only. |
| `matrix` | no | Path to a matrix JSON that replaces the bundled one. |
| `fail-on-unsupported` | no | `true` by default. Set `false` to report without failing. |

Target names are `<distribution>-<release>`: `ubuntu-22.04`, `debian-12`,
`alpine-3.20`, `rocky-9`, `almalinux-8`, `fedora-42`, `amzn-2023`,
`opensuse-leap-15.6`, `arch-rolling`, `centos-7`.

The action also runs on its own, which is useful on a jump host that has no
binutils installed:

```console
$ node src/cli.js --binary ./myapp --targets ubuntu-22.04,debian-12
```

The measured matrix, the raw rows it came from and the harvesting script are
public: [github.com/luckyray/glibc-matrix](https://github.com/luckyray/glibc-matrix).

## Waitlist: get the matrix, and know when it changes

The 27-release matrix as a printable cheat sheet - one page with every
distribution, both gates side by side, and the fixes that do not work:

**[Get the 27-distribution cheat sheet (PDF)](https://readelf.com/cheatsheet/)**

The same data in CSV form is in this repository at
[`data/matrix.csv`](data/matrix.csv), and the machine-readable matrix the
action compares against is at [`data/matrix.json`](data/matrix.json).

Every row was read out of the official image rather than copied from a wiki,
so it is worth re-measuring when a release ships. Subscribe and you get the
PDF plus a note when a row changes.
