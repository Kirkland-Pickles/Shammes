import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import pkg from '../package.json' with { type: 'json' };

const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
const release = process.env.SHAMMES_RELEASE === 'true';
const tags = release || existsSync('.git') ? git('tag', '--merged', 'HEAD', '--sort=-version:refname', '--list', 'v*') : '';
const latest = tags.split(/\r?\n/).find(tag => /^v\d+\.\d+\.\d+$/.test(tag));
let version = latest?.slice(1) ?? pkg.version;
if (release) {
  if (!latest) throw new Error('No release tag found.');
  if (git('rev-parse', latest + '^{commit}') !== git('rev-parse', 'HEAD')) {
    version = version.replace(/\d+$/, patch => String(Number(patch) + 1));
  }
}

mkdirSync('dist', { recursive: true });
writeFileSync('dist/version.json', JSON.stringify({ version }));
if (release && process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `version=${version}\n`);
