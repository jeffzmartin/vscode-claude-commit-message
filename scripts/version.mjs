// Version numbers are yyyy.m.build: the year, the month (no leading zero,
// which semver and the VS Code Marketplace forbid), and a build counter that
// starts at 1 each month. `2026.12.0` means no build has been made yet that
// month.
//
//   node scripts/version.mjs           bump to the next build and print it
//   node scripts/version.mjs --dry-run print the next build, change nothing
//
// Updates package.json and package-lock.json. Uses the local date.

import { readFile, writeFile } from 'node:fs/promises';

const dryRun = process.argv.includes('--dry-run');

function nextVersion(current, date = new Date()) {
  const year = date.getFullYear();
  const month = date.getMonth() + 1;
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(current);
  const sameMonth = match && Number(match[1]) === year && Number(match[2]) === month;
  const build = sameMonth ? Number(match[3]) + 1 : 1;
  return `${year}.${month}.${build}`;
}

async function updateJson(file, update) {
  const json = JSON.parse(await readFile(file, 'utf8'));
  update(json);
  await writeFile(file, JSON.stringify(json, null, 2) + '\n');
}

const pkg = JSON.parse(await readFile('package.json', 'utf8'));
const version = nextVersion(pkg.version);

if (!dryRun) {
  await updateJson('package.json', (json) => {
    json.version = version;
  });
  await updateJson('package-lock.json', (json) => {
    json.version = version;
    if (json.packages?.['']) json.packages[''].version = version;
  });
}

console.log(dryRun ? `${pkg.version} -> ${version} (dry run)` : `${pkg.version} -> ${version}`);
