#!/usr/bin/env node
'use strict';
// Smoke gate for the native Windows binaries, run in release.yml after the
// locked cargo rebuilds and runnable locally:
//
//   node scripts/smoke-native-bins.js [--bin-root <dir>]
//
// Why smoke instead of a byte diff: locked rebuilds are NOT byte-identical
// to the versioned blobs (build paths and timestamps are embedded), so a
// `git diff` gate on bin/ would fail clean builds. Parity is proven by
// executing each fresh binary's minimum smoke instead:
//
//   helper   - wrong argv must exit 2 with the TELEVAULT-VERIFY fail token
//   cfapi    - first stdout line must be the ready JSON (read-only mode)
//   shellext - DLL exports must include DllGetClassObject, and the crate's
//              own cargo tests must pass (the DLL cannot run standalone)
//   rclone   - third-party blob: existence + `rclone version` trivial run
//   winfsp   - third-party installer blob: existence + MSI magic (MSCF)
//              only; never executed in CI (installing a driver in the
//              runner is out of scope). Unsigned — code-signing is a
//              separate, not-yet-authorized workstream (P1-4).
//
// Exit codes: 0 = all smokes pass, 1 = a smoke failed (the failing binary is
// named on stderr), 2 = script error. --bin-root (or env
// TELEVAULT_SMOKE_BIN_ROOT) points the gate at a copied vendor tree, which is
// how the red scenario is proven without touching the real tree.

const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DESKTOP_ROOT = path.resolve(__dirname, '..');
const argv = process.argv.slice(2);
let binRoot = process.env.TELEVAULT_SMOKE_BIN_ROOT || path.join(DESKTOP_ROOT, 'vendor');
for (let index = 0; index < argv.length; index += 1) {
  if (argv[index] === '--bin-root' && argv[index + 1]) {
    binRoot = path.resolve(argv[index + 1]);
    index += 1;
  } else {
    process.stderr.write(`smoke-native-bins: unknown argument ${argv[index]}\n`);
    process.exit(2);
  }
}

const HELPER_EXE = path.join(binRoot, 'televault-safe-open', 'televault-safe-open-helper.exe');
const CFAPI_EXE = path.join(binRoot, 'televault-cfapi', 'bin', 'televault-cfapi.exe');
const SHELLEXT_DLL = path.join(binRoot, 'televault-shellext', 'bin', 'televault_shellext.dll');
const SHELLEXT_MANIFEST = path.join(DESKTOP_ROOT, 'vendor', 'televault-shellext', 'Cargo.toml');
const RCLONE_EXE = path.join(binRoot, 'rclone.exe');
const WINFSP_MSI = path.join(binRoot, 'winfsp.msi');

const failures = [];

function record(name, ok, detail) {
  if (ok) {
    process.stdout.write(`smoke ${name}: OK\n`);
  } else {
    failures.push(name);
    process.stderr.write(`smoke ${name}: FAIL ${detail}\n`);
  }
}

function smokeHelper() {
  const name = 'televault-safe-open-helper.exe';
  if (!fs.existsSync(HELPER_EXE)) {
    record(name, false, 'missing');
    return;
  }
  const result = spawnSync(HELPER_EXE, [], {
    input: '',
    encoding: 'utf8',
    timeout: 10_000,
    windowsHide: true,
  });
  const stderrText = result.stderr || '';
  const ok = result.status === 2
    && stderrText.includes('TELEVAULT-VERIFY fail:invalid-request')
    && (result.stdout || '').length === 0;
  record(name, ok, `exit=${result.status} stderr=${stderrText.trim()}`);
}

function smokeCfapi() {
  return new Promise((resolve) => {
    const name = 'televault-cfapi.exe';
    if (!fs.existsSync(CFAPI_EXE)) {
      record(name, false, 'missing');
      resolve();
      return;
    }
    const child = spawn(CFAPI_EXE, [], {
      windowsHide: true,
      env: { ...process.env, TELEVAULT_CFAPI_READ_ONLY: '1' },
    });
    let buffer = '';
    let settled = false;
    const finish = (ok, detail) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child.stdin.end(); } catch { /* already closed */ }
      record(name, ok, detail);
      resolve();
    };
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
      finish(false, 'timeout waiting for ready line');
    }, 15_000);
    child.on('error', (error) => finish(false, `spawn ${error.code || 'error'}`));
    child.stdout.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      const newlineAt = buffer.indexOf('\n');
      if (newlineAt < 0) return;
      const line = buffer.slice(0, newlineAt).trim();
      try {
        const parsed = JSON.parse(line);
        finish(parsed.ready === true, `first line not ready: ${line.slice(0, 80)}`);
      } catch {
        finish(false, `first line not json: ${line.slice(0, 80)}`);
      }
    });
    child.stdin.write('\n');
  });
}

function peExportNames(buffer) {
  if (buffer.readUInt16LE(0) !== 0x5A4D) throw new Error('pe-parse-failed');
  const peOffset = buffer.readUInt32LE(0x3C);
  if (buffer.toString('ascii', peOffset, peOffset + 4) !== 'PE\0\0') throw new Error('pe-parse-failed');
  const coffOffset = peOffset + 4;
  const sectionCount = buffer.readUInt16LE(coffOffset + 2);
  const optionalSize = buffer.readUInt16LE(coffOffset + 16);
  const optionalOffset = coffOffset + 20;
  const magic = buffer.readUInt16LE(optionalOffset);
  const directoryOffset = optionalOffset + (magic === 0x20B ? 112 : 96);
  const exportRva = buffer.readUInt32LE(directoryOffset);
  if (exportRva === 0) return [];
  const sectionOffset = optionalOffset + optionalSize;
  const rvaToOffset = (rva) => {
    for (let index = 0; index < sectionCount; index += 1) {
      const base = sectionOffset + index * 40;
      const virtualSize = buffer.readUInt32LE(base + 8);
      const virtualAddress = buffer.readUInt32LE(base + 12);
      const rawSize = buffer.readUInt32LE(base + 16);
      const rawPointer = buffer.readUInt32LE(base + 20);
      const span = Math.max(virtualSize, rawSize);
      if (rva >= virtualAddress && rva < virtualAddress + span) {
        return rawPointer + (rva - virtualAddress);
      }
    }
    throw new Error('pe-parse-failed');
  };
  const exportOffset = rvaToOffset(exportRva);
  const nameCount = buffer.readUInt32LE(exportOffset + 24);
  const namesRva = buffer.readUInt32LE(exportOffset + 32);
  const namesOffset = rvaToOffset(namesRva);
  const names = [];
  for (let index = 0; index < nameCount; index += 1) {
    const nameRva = buffer.readUInt32LE(namesOffset + index * 4);
    const nameOffset = rvaToOffset(nameRva);
    let end = nameOffset;
    while (buffer[end] !== 0) end += 1;
    names.push(buffer.toString('ascii', nameOffset, end));
  }
  return names;
}

function smokeSheellext() {
  const name = 'televault_shellext.dll';
  if (!fs.existsSync(SHELLEXT_DLL)) {
    record(name, false, 'missing');
    return;
  }
  try {
    const names = peExportNames(fs.readFileSync(SHELLEXT_DLL));
    if (!names.includes('DllGetClassObject')) {
      record(name, false, `DllGetClassObject not exported (${names.length} exports)`);
      return;
    }
  } catch (error) {
    record(name, false, error.message);
    return;
  }
  const cargoTargetDir = path.join(os.tmpdir(), 'televault-smoke-cargo-target');
  const result = spawnSync('cargo', [
    'test', '--offline', '--locked',
    '--manifest-path', SHELLEXT_MANIFEST,
  ], {
    encoding: 'utf8',
    timeout: 600_000,
    windowsHide: true,
    env: { ...process.env, CARGO_TARGET_DIR: cargoTargetDir },
  });
  if (result.error) {
    record(name, false, `cargo unavailable: ${result.error.code || 'error'}`);
    return;
  }
  record(name, result.status === 0, `cargo test exit=${result.status}`);
}

function smokeRclone() {
  const name = 'rclone.exe';
  if (!fs.existsSync(RCLONE_EXE)) {
    record(name, false, 'missing');
    return;
  }
  const result = spawnSync(RCLONE_EXE, ['version'], {
    encoding: 'utf8',
    timeout: 10_000,
    windowsHide: true,
  });
  const stdoutText = result.stdout || '';
  const ok = result.status === 0 && stdoutText.includes('rclone');
  record(name, ok, `exit=${result.status} out=${stdoutText.trim().slice(0, 80)}`);
}

function smokeWinfsp() {
  const name = 'winfsp.msi';
  if (!fs.existsSync(WINFSP_MSI)) {
    record(name, false, 'missing');
    return;
  }
  const handle = fs.openSync(WINFSP_MSI, 'r');
  try {
    const header = Buffer.alloc(4);
    fs.readSync(handle, header, 0, 4, 0);
    // CFB compound file magic (D0 CF 11 E0) — MSI containers start with it.
    const ok = header[0] === 0xd0 && header[1] === 0xcf && header[2] === 0x11 && header[3] === 0xe0;
    record(name, ok, ok ? 'CFB magic ok' : `magic=${header.toString('hex')}`);
  } catch (error) {
    record(name, false, error.message);
  } finally {
    fs.closeSync(handle);
  }
}

async function main() {
  smokeHelper();
  await smokeCfapi();
  smokeSheellext();
  smokeRclone();
  smokeWinfsp();
  if (failures.length > 0) {
    process.stderr.write(`smoke gate FAILED: ${failures.join(', ')}\n`);
    process.exit(1);
  }
  process.stdout.write('smoke gate: all native binaries OK\n');
}

main().catch(() => process.exit(2));
