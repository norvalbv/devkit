/** Whether a recording still shows the app's current code, and so whether running its flow again could
 * show anything new. */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { isTestPath } from '../../../gate-engine/config.mts';
import { matchesRepoGlob } from '../../../skills/_devkit/review-roots.mjs';
import { digest, sha256 } from '../fs-helpers.mts';
import { readEvidenceConfig } from '../ship/evidence/config.mts';
import { VIDEO_CAP } from '../ship/evidence/media.mts';
import { type EvidenceEntry, evidenceDir, readManifest, workingTree } from './manifest.mts';

/** A manifest is a local file anyone can edit: only a hex tree id may reach a git call. */
export const SAFE_TREE = /^[0-9a-f]{40,64}$/;

function gitPaths(root: string, args: string[], paths: readonly string[] = []): string[] | null {
  const specs = paths.map((path) => `:(literal)${path}`);
  const out = spawnSync('git', [...args, '--', ...specs], { cwd: root, encoding: 'utf8' });
  return out.status === 0 ? out.stdout.split('\0').filter(Boolean) : null;
}

/** The files the app runs (not tests, markdown or ignored files) that differ between a capture's `tree`
 * and `current`, among `paths` or anywhere without them; null when git cannot say. */
export function appDrift(
  root: string,
  tree: string | null,
  current: string,
  paths?: readonly string[],
): string[] | null {
  if (!tree || !SAFE_TREE.test(tree)) return null;
  // Renames are off, or a file moved to a path the app never runs would hide the one it lost.
  const off = gitPaths(root, ['diff', '--name-only', '--no-renames', '-z', tree, current], paths);
  const support = readEvidenceConfig(root)?.supportPaths ?? [];
  const run = off?.filter(
    (path) =>
      !isTestPath(path) && ![...support, '**/*.md'].some((glob) => matchesRepoGlob(path, glob)),
  );
  if (!run?.length) return run ?? null;
  const others = ['ls-files', '-z', '--others', '--ignored', '--exclude-standard'];
  const ignored = new Set(gitPaths(root, others, run));
  return run.filter((path) => !ignored.has(path));
}

const CLAIM_STRING = /(['"`])(C[1-9]\d{0,2})\1/g;

/** Whether ship could not use a passing capture as it stands, so an edited flow may run again: the
 * script names a claim no still is tagged with, or the video is too big to attach. */
function unusable(last: readonly EvidenceEntry[], script: string): boolean {
  const tagged = new Set(last.flatMap((entry) => entry.step?.claims ?? []));
  return (
    [...script.matchAll(CLAIM_STRING)].some(([, , claim]) => !tagged.has(claim)) ||
    last.some((entry) => entry.kind === 'video' && entry.bytes > VIDEO_CAP)
  );
}

/** Why `flow` need not run again, from its last capture, or null when a run could show something new. */
export function repeatOf(
  root: string,
  flow: string,
  flowPath: string,
): { passed: boolean; why: string } | null {
  const dir = evidenceDir(root);
  const last = readManifest(dir).filter((entry) => entry.flow === flow);
  if (!last.length) return null;
  const [{ passed, tree, script, capturedAt, error }] = last;
  const source = existsSync(flowPath) ? readFileSync(flowPath) : Buffer.alloc(0);
  const edited = script !== digest(source);
  if (edited && (!passed || unusable(last, source.toString()))) return null;
  const intact = ({ file, sha256: sha }: EvidenceEntry) =>
    existsSync(join(dir, file)) && sha256(join(dir, file)) === sha;
  if (passed && !last.every(intact)) return null;
  const current = workingTree(root);
  const off = current && appDrift(root, tree, current);
  if (!off || off.some((path) => path !== relative(root, flowPath))) return null;
  return {
    passed,
    why: passed
      ? `flow "${flow}" already passed at ${capturedAt} and nothing the app runs has changed since, so it was not run again`
      : `flow "${flow}" was not run: it failed at ${capturedAt} and neither it nor anything the app runs has changed since, so it would fail the same way. Change the flow or the app, then run it again\n  its capture: ${join(dir, last[0].file)}\n  its error: ${error ?? 'not recorded'}`,
  };
}
