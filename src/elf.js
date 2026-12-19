'use strict';

// ELF parser: reads the symbol version requirements out of a binary.
//
// It does not shell out to readelf(1). The whole point of this project is that
// the box you need to check a binary on often has no binutils installed
// (debian:12-slim has neither `file` nor `readelf`), and a CI job should not
// depend on a package manager to answer a question about an ELF file.
//
// Two independent facts are extracted:
//   1. PT_INTERP  - is there a dynamic loader, and is it musl or glibc?
//   2. .gnu.version_r - which GLIBC_/GLIBCXX_ symbol versions are required?
//
// Both 32-bit and 64-bit, little- and big-endian inputs are handled.

const SHT_GNU_VERNEED = 0x6ffffffe;
const PT_INTERP = 3;
const PT_DYNAMIC = 2;

const MACHINES = {
  3: 'i386',
  40: 'arm',
  62: 'x86-64',
  183: 'aarch64',
  243: 'riscv',
};

class ElfError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ElfError';
  }
}

function readCString(bytes, offset) {
  if (offset < 0 || offset >= bytes.length) return '';
  let end = offset;
  while (end < bytes.length && bytes[end] !== 0) end++;
  return bytes.toString('latin1', offset, end);
}

function parseElf(buffer) {
  const bytes = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);

  if (bytes.length < 16) {
    throw new ElfError(`file is too small to be an ELF binary (${bytes.length} bytes)`);
  }
  if (bytes[0] !== 0x7f || bytes[1] !== 0x45 || bytes[2] !== 0x4c || bytes[3] !== 0x46) {
    throw new ElfError('not an ELF file (bad magic)');
  }

  const eiClass = bytes[4];
  const eiData = bytes[5];
  if (eiClass !== 1 && eiClass !== 2) {
    throw new ElfError(`unsupported ELF class ${eiClass}`);
  }
  if (eiData !== 1 && eiData !== 2) {
    throw new ElfError(`unsupported ELF data encoding ${eiData}`);
  }

  const is64 = eiClass === 2;
  const le = eiData === 1;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  const u16 = (o) => dv.getUint16(o, le);
  const u32 = (o) => dv.getUint32(o, le);
  const u64 = (o) => Number(dv.getBigUint64(o, le));

  const type = u16(16);
  const machine = u16(18);

  const phoff = is64 ? u64(0x20) : u32(0x1c);
  const shoff = is64 ? u64(0x28) : u32(0x20);
  const phentsize = is64 ? u16(0x36) : u16(0x2a);
  const phnum = is64 ? u16(0x38) : u16(0x2c);
  const shentsize = is64 ? u16(0x3a) : u16(0x2e);
  const shnum = is64 ? u16(0x3c) : u16(0x30);

  // --- program headers: PT_INTERP tells us the loader ---
  let interp = null;
  let hasDynamic = false;
  for (let p = 0; p < phnum && phentsize; p++) {
    const po = phoff + p * phentsize;
    if (po + 4 > bytes.length) break;
    const ptype = u32(po);
    if (ptype === PT_INTERP) {
      const off = is64 ? u64(po + 8) : u32(po + 4);
      const size = is64 ? u64(po + 32) : u32(po + 16);
      if (off + size <= bytes.length) {
        interp = readCString(bytes, off).replace(/\0+$/, '');
      }
    } else if (ptype === PT_DYNAMIC) {
      hasDynamic = true;
    }
  }

  const info = {
    is64,
    littleEndian: le,
    type,
    machine,
    arch: MACHINES[machine] || `machine ${machine}`,
    interp,
    hasDynamic,
    needs: [],
    sections: 0,
  };

  // --- section headers: .gnu.version_r carries the version requirements ---
  if (!shoff || !shnum || !shentsize) return info;

  const sections = [];
  for (let i = 0; i < shnum; i++) {
    const o = shoff + i * shentsize;
    if (o + shentsize > bytes.length) break;
    sections.push(
      is64
        ? {
            type: u32(o + 4),
            off: u64(o + 0x18),
            size: u64(o + 0x20),
            link: u32(o + 0x28),
          }
        : {
            type: u32(o + 4),
            off: u32(o + 0x10),
            size: u32(o + 0x14),
            link: u32(o + 0x18),
          }
    );
  }
  info.sections = sections.length;

  const verneed = sections.find((s) => s.type === SHT_GNU_VERNEED);
  if (!verneed) return info;
  const dynstr = sections[verneed.link];
  if (!dynstr) return info;

  const names = [];
  let needOff = verneed.off;
  const needEnd = verneed.off + verneed.size;
  let guard = 0;

  while (needOff < needEnd && guard++ < 4096) {
    const vnCnt = u16(needOff + 2);
    const vnAux = u32(needOff + 8);
    const vnNext = u32(needOff + 12);
    let aux = needOff + vnAux;
    for (let k = 0; k < vnCnt; k++) {
      const vnaName = u32(aux + 8);
      const vnaNext = u32(aux + 12);
      names.push(readCString(bytes, dynstr.off + vnaName));
      if (!vnaNext) break;
      aux += vnaNext;
    }
    if (!vnNext) break;
    needOff += vnNext;
  }

  info.needs = names;
  return info;
}

module.exports = { parseElf, ElfError, MACHINES };
