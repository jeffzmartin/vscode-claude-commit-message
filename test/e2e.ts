// End-to-end check against the real Claude CLI (uses your sign-in; makes a few small requests).
// Run: npm run e2e
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ClaudeCli, locateClaude } from '../src/core/claude';
import { Git } from '../src/core/git';
import { generateCommitMessage } from '../src/core/pipeline';
import { Logger } from '../src/core/types';
import { baseSettings } from './helpers';

const log: Logger = {
  info: (m) => console.log(`  [info] ${m}`),
  warn: (m) => console.log(`  [warn] ${m}`),
  error: (m) => console.log(`  [error] ${m}`),
};

function makeRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'ccm-e2e-'));
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], {
      cwd: dir,
      encoding: 'utf8',
    });
  git('init', '-q', '-b', 'feature/PAY-142-retry-webhooks');
  const write = (p: string, c: string) => {
    mkdirSync(join(dir, p, '..'), { recursive: true });
    writeFileSync(join(dir, p), c);
  };
  return { dir, git, write };
}

async function main() {
  const located = await locateClaude({ extensionRoots: [join(homedir(), '.vscode', 'extensions')] });
  if (!located) {
    throw new Error('Claude CLI not found');
  }
  console.log(`Claude CLI: ${located.path} (${located.source})`);
  const claude = new ClaudeCli({ binary: located.path, safeMode: true, extraArgs: [], timeoutMs: 180000, log });

  // 1) Small staged change -> single request.
  {
    const r = makeRepo();
    r.write(
      'src/webhooks.js',
      `export async function deliver(url, payload) {\n  const res = await fetch(url, { method: 'POST', body: JSON.stringify(payload) });\n  return res.ok;\n}\n`,
    );
    r.git('add', '.');
    r.git('commit', '-qm', 'PAY-101: Add webhook delivery');
    r.git('commit', '--allow-empty', '-qm', 'PAY-120: Log webhook failures');
    r.write(
      'src/webhooks.js',
      `const MAX_ATTEMPTS = 5;\n\nexport async function deliver(url, payload, attempt = 1) {\n  const res = await fetch(url, { method: 'POST', body: JSON.stringify(payload) });\n  if (res.ok) {\n    return true;\n  }\n  if (res.status >= 500 && attempt < MAX_ATTEMPTS) {\n    await new Promise((r) => setTimeout(r, 2 ** attempt * 100));\n    return deliver(url, payload, attempt + 1);\n  }\n  return false;\n}\n`,
    );
    r.write('notes.txt', 'unstaged scratch notes - must not appear\n');
    r.git('add', 'src/webhooks.js');
    console.log('\n=== Small staged change ===');
    const t = Date.now();
    let firstText: number | undefined;
    let updates = 0;
    const result = await generateCommitMessage({
      git: new Git('git', r.dir),
      claude,
      settings: baseSettings,
      log,
      onMessageText: () => {
        firstText ??= Date.now();
        updates++;
      },
    });
    console.log(`--- ${result.strategy}, ${result.requests} request(s), ${((Date.now() - t) / 1000).toFixed(1)}s ---`);
    if (!firstText || updates < 2) {
      throw new Error(`Expected the message to stream in; got ${updates} update(s).`);
    }
    console.log(`  streamed in ${updates} update(s); first text after ${((firstText - t) / 1000).toFixed(1)}s`);
    console.log(result.message);
    rmSync(r.dir, { recursive: true, force: true });
  }

  // 2) Large changeset (this project's own sources, unstaged) -> forced chunked path.
  {
    const r = makeRepo();
    r.write('README.md', '# placeholder\n');
    r.git('add', '.');
    r.git('commit', '-qm', 'Initial commit');
    const root = resolve(__dirname, '..', '..');
    for (const p of ['src', 'test', 'scripts', 'package.json', 'tsconfig.json']) {
      cpSync(join(root, p), join(r.dir, p), { recursive: true });
    }
    writeFileSync(join(r.dir, 'package-lock.json'), '{}\n');
    console.log('\n=== Large unstaged changeset (forced chunking) ===');
    const t = Date.now();
    const result = await generateCommitMessage({
      git: new Git('git', r.dir),
      claude,
      settings: { ...baseSettings, singlePassMaxChars: 30000, chunkMaxChars: 25000 },
      log,
      progress: (m) => console.log(`  [progress] ${m}`),
    });
    console.log(`--- ${result.strategy}, ${result.requests} request(s), ${((Date.now() - t) / 1000).toFixed(1)}s ---`);
    console.log(result.message);
    rmSync(r.dir, { recursive: true, force: true });
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
