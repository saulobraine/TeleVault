'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const target = 'x86_64-pc-windows-msvc';
const outputName = 'televault-node.win32-x64-msvc.node';

if (process.platform !== 'win32' || process.arch !== 'x64') {
  process.stderr.write('Rust Core native packaging currently supports Windows x64 MSVC only.\n');
  process.exit(2);
}

const cargo = spawnSync('cargo', [
  'build', '--release', '--locked', '--target', target, '-p', 'televault-node',
], { cwd: root, stdio: 'inherit', windowsHide: true });
if (cargo.error) throw cargo.error;
if (cargo.status !== 0) process.exit(cargo.status || 1);

const source = path.join(root, 'target', target, 'release', 'televault_node.dll');
const destinationDir = path.join(root, 'apps', 'desktop', 'vendor', 'televault-node');
const destination = path.join(destinationDir, outputName);
if (!fs.existsSync(source)) {
  throw new Error('Rust Core build completed but expected native library was not found: ' + source);
}
fs.mkdirSync(destinationDir, { recursive: true });
fs.copyFileSync(source, destination);
process.stdout.write('Built and staged Rust Core native module: ' + destination + '\n');
