// Publish the .vsix that `npm run package` built for the current version.
//
//   node scripts/publish.mjs              VS Code Marketplace and Open VSX
//   node scripts/publish.mjs marketplace  VS Code Marketplace only
//   node scripts/publish.mjs openvsx      Open VSX only (Cursor, Windsurf, VSCodium)
//
// Tokens come from the environment: VSCE_PAT for the Marketplace (or a prior
// `npx vsce login jeffzmartin`) and OVSX_PAT for Open VSX.

import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

const targets = { marketplace: ['vsce', 'publish', '--packagePath'], openvsx: ['ovsx', 'publish'] };

const arg = process.argv[2];
if (arg && !(arg in targets)) {
  console.error(`Unknown target "${arg}". Use one of: ${Object.keys(targets).join(', ')}.`);
  process.exit(1);
}

const pkg = JSON.parse(await readFile('package.json', 'utf8'));
const vsix = `${pkg.name}-${pkg.version}.vsix`;
if (!existsSync(vsix)) {
  console.error(`${vsix} not found. Run \`npm run package\` first.`);
  process.exit(1);
}

for (const name of arg ? [arg] : Object.keys(targets)) {
  console.log(`\nPublishing ${vsix} to ${name}...`);
  const result = spawnSync('npx', ['--no-install', ...targets[name], vsix], {
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
  if (result.status !== 0) {
    console.error(`Publishing to ${name} failed.`);
    process.exit(result.status ?? 1);
  }
}
