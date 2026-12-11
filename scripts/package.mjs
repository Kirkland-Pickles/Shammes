import { execFileSync } from 'node:child_process';
import { copyFile, mkdtempDisposable, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import metadata from '../dist/version.json' with { type: 'json' };

await using bundle = await mkdtempDisposable('dist/bundle-');
const exe = 'src-tauri/target/release/shammes.exe';
await copyFile(exe, bundle.path + '/Shammes.exe');
await copyFile('LICENSE', bundle.path + '/LICENSE');

const portableOnly = process.argv.includes('--portable');
const revision = portableOnly && process.env.GITHUB_SHA ? '-' + process.env.GITHUB_SHA.slice(0, 7) : '';
const name = `Shammes-windows-x64-${metadata.version}${revision}`;
const zip = resolve('dist', name + '.zip');
execFileSync('tar.exe', ['-a', '-cf', zip, 'Shammes.exe', 'LICENSE'], { cwd: bundle.path });
const extracted = execFileSync('tar.exe', ['-xOf', zip, 'Shammes.exe'], { maxBuffer: 64 << 20 });
if (!extracted.equals(await readFile(exe))) throw new Error('Portable EXE did not match the build.');
console.log(zip);

if (!portableOnly) {
  const { build, Platform, Arch } = await import('electron-builder');
  const files = await build({
    prepackaged: bundle.path,
    config: { extraMetadata: metadata },
    targets: Platform.WINDOWS.createTarget('nsis', Arch.x64),
    publish: 'never',
  });
  if (!files.includes(resolve('dist', name + '.exe'))) throw new Error('Missing update installer.');
}
