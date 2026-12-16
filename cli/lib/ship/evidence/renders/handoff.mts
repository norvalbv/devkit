// Where the regression step leaves a capture's claim renders for the renders step to upload: inside
// the repository's own git dir, read only when it is this user's and holds no symlink.
import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { artifactsDir } from '../../../baseline-status/regression/artifacts.mts';
import { NEAR_RENDER, RENDER_FILE, TEXT_CAP, TEXT_FILE } from '../media.mts';

/** The largest render uploaded: GitHub's image limit. */
export const RENDER_CAP = 10 * 1024 * 1024;

/** The repository's own git dir, shared by its worktrees and private to the user who owns it. */
export const commonDir = (checkout: string): string =>
  execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
    cwd: checkout,
    encoding: 'utf8',
  }).trim();

/** Where the regression step leaves one PR head's renders for the renders step to upload. */
export const rendersHandoff = (checkout: string, repo: string, pr: string, head: string): string =>
  join(
    commonDir(checkout),
    'devkit',
    'renders',
    `${repo.replace('/', '--')}-${pr}-${head.slice(0, 12)}`,
  );

/** Whether `path` is a real file (or directory), never a symlink to one. */
export const plainEntry = (path: string, kind: 'file' | 'dir'): boolean => {
  const stat = existsSync(path) ? lstatSync(path) : null;
  return stat !== null && (kind === 'file' ? stat.isFile() : stat.isDirectory());
};

/** Whether `dir` is a real directory this user owns that no one else can write into: renders are
 * uploaded publicly, so a directory another user could plant files in is never read. */
export function ownDir(dir: string): boolean {
  if (!plainEntry(dir, 'dir')) return false;
  const stat = lstatSync(dir);
  const uid = process.getuid?.();
  return (uid === undefined || stat.uid === uid) && (stat.mode & 0o022) === 0;
}

/** A hand-off this old was left by a renders step that never read it (it timed out waiting for the
 * PR's lock, or ship was killed), so the next hand-off in this repository removes it. */
const ABANDONED_MS = 7 * 24 * 60 * 60 * 1000;

/** Remove the hand-offs no renders step will read: this PR's for other heads, which a capture of
 * this head supersedes (the caller holds this PR's lock), and any left a week or more ago. */
function sweep(handoff: string): void {
  const parent = dirname(handoff);
  if (!ownDir(parent)) return;
  const own = basename(handoff);
  const pr = own.slice(0, -12);
  for (const name of readdirSync(parent)) {
    const path = join(parent, name);
    if (name === own || !plainEntry(path, 'dir')) continue;
    const superseded = name.startsWith(pr) && /^[0-9a-f]{12}$/.test(name.slice(pr.length));
    if (superseded || Date.now() - lstatSync(path).mtimeMs >= ABANDONED_MS)
      rmSync(path, { recursive: true, force: true });
  }
}

/** Copy each run's claim-named images out of a capture's evidence dir, which ship deletes. A
 * symlink is never followed: only a file the run wrote itself can be uploaded. */
export function handOffRenders(evidenceDir: string, handoff: string): number {
  sweep(handoff);
  rmSync(handoff, { recursive: true, force: true });
  let copied = 0;
  for (const run of ['red', 'green']) {
    const from = artifactsDir(evidenceDir, run);
    if (!plainEntry(from, 'dir')) continue;
    for (const name of readdirSync(from).sort()) {
      const claimed = RENDER_FILE.test(name) || TEXT_FILE.test(name);
      if (!(claimed || NEAR_RENDER.test(name)) || !plainEntry(join(from, name), 'file')) continue;
      mkdirSync(join(handoff, run), { recursive: true, mode: 0o700 });
      // A name no pattern takes is passed on empty, for the renders step to say why it is not shown.
      if (!claimed) {
        writeFileSync(join(handoff, run, name), '');
        continue;
      }
      // A render past what the renders step uploads (an image) or diffs (a text) is never read there,
      // so its bytes are never copied: an empty file of its size keeps what it needs to say so.
      const { size } = lstatSync(join(from, name));
      const to = join(handoff, run, name);
      if (size <= (TEXT_FILE.test(name) ? TEXT_CAP : RENDER_CAP))
        copyFileSync(join(from, name), to);
      else {
        writeFileSync(to, '');
        truncateSync(to, size);
      }
      copied += 1;
    }
  }
  return copied;
}
