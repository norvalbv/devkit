// Where the regression step leaves a capture's claim renders for the renders step to upload: inside
// the repository's own git dir, read only when it is this user's and holds no symlink.
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, rmSync, truncateSync, writeFileSync, } from 'node:fs';
import { join } from 'node:path';
import { artifactsDir } from '../../../baseline-status/regression/artifacts.mjs';
import { NEAR_RENDER, RENDER_FILE, TEXT_CAP, TEXT_FILE } from '../media.mjs';
/** The largest render uploaded: GitHub's image limit. */
export const RENDER_CAP = 10 * 1024 * 1024;
/** The repository's own git dir, shared by its worktrees and private to the user who owns it. */
export const commonDir = (checkout) => execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
    cwd: checkout,
    encoding: 'utf8',
}).trim();
/** Where the regression step leaves one PR head's renders for the renders step to upload. */
export const rendersHandoff = (checkout, repo, pr, head) => join(commonDir(checkout), 'devkit', 'renders', `${repo.replace('/', '--')}-${pr}-${head.slice(0, 12)}`);
/** Whether `path` is a real file (or directory), never a symlink to one. */
export const plainEntry = (path, kind) => {
    const stat = existsSync(path) ? lstatSync(path) : null;
    return stat !== null && (kind === 'file' ? stat.isFile() : stat.isDirectory());
};
/** Whether `dir` is a real directory this user owns that no one else can write into: renders are
 * uploaded publicly, so a directory another user could plant files in is never read. */
export function ownDir(dir) {
    if (!plainEntry(dir, 'dir'))
        return false;
    const stat = lstatSync(dir);
    const uid = process.getuid?.();
    return (uid === undefined || stat.uid === uid) && (stat.mode & 0o022) === 0;
}
/** Copy each run's claim-named images out of a capture's evidence dir, which ship deletes. A
 * symlink is never followed: only a file the run wrote itself can be uploaded. */
export function handOffRenders(evidenceDir, handoff) {
    rmSync(handoff, { recursive: true, force: true });
    let copied = 0;
    for (const run of ['red', 'green']) {
        const from = artifactsDir(evidenceDir, run);
        if (!plainEntry(from, 'dir'))
            continue;
        for (const name of readdirSync(from).sort()) {
            const claimed = RENDER_FILE.test(name) || TEXT_FILE.test(name);
            if (!(claimed || NEAR_RENDER.test(name)) || !plainEntry(join(from, name), 'file'))
                continue;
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
