// Turn a screen recording into images/demo.gif for the README.
//
//   node scripts/demo-gif.mjs <recording.mov|mp4> [--from 1.5] [--to 9] [--width 800] [--fps 15]
//
// --from and --to trim the recording (seconds). Needs ffmpeg on PATH.
// The GIF is not packaged in the .vsix: vsce points the README at the copy on
// GitHub, so commit and push images/demo.gif before publishing.

import { spawnSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';

const args = process.argv.slice(2);
const input = args.find((a, i) => !a.startsWith('--') && !args[i - 1]?.startsWith('--'));
const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : fallback;
};

if (!input || !existsSync(input)) {
  console.error('Usage: node scripts/demo-gif.mjs <recording.mov|mp4> [--from s] [--to s] [--width px] [--fps n]');
  process.exit(1);
}

const output = 'images/demo.gif';
const width = opt('width', '800');
const fps = opt('fps', '15');
const trim = [];
if (opt('from')) trim.push('-ss', opt('from'));
if (opt('to')) trim.push('-to', opt('to'));

// One pass with a generated palette keeps text in the editor sharp.
const filter =
  `fps=${fps},scale=${width}:-1:flags=lanczos,split[a][b];` +
  `[a]palettegen=max_colors=128:stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=5:diff_mode=rectangle`;

const result = spawnSync('ffmpeg', ['-y', ...trim, '-i', input, '-vf', filter, '-loop', '0', output], {
  stdio: 'inherit',
});
if (result.error || result.status !== 0) {
  console.error(result.error ? `Could not run ffmpeg: ${result.error.message}` : 'ffmpeg failed.');
  process.exit(1);
}

const mb = statSync(output).size / 1024 / 1024;
console.log(`\nWrote ${output} (${mb.toFixed(1)} MB).`);
if (mb > 8) console.log('That is large for a README. Try --width 640, --fps 10, or a shorter clip.');
