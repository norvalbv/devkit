// The pre-gate check of a PR body's claims: the template's rules, and that every claim saying it is
// Shown: has a passing QA capture tagged with it that ran exactly the code this ship sends.
import { spawnSync } from 'node:child_process';
import { posix } from 'node:path';
import {
  type EvidenceEntry,
  evidenceDir,
  readManifest,
  workingTree,
} from '../../../machine/manifest.mts';
import { loadManifest } from '../../../reconcile.mts';
import { errorMessage } from '../../review/shared/common.mts';
import { withoutClaimRegions } from '../block.mts';
import { claimProblems, hasLine, parseClaims } from '../claims.mts';
import { readClaimsConfig } from '../config.mts';
import { drifted, SAFE_TREE } from '../publish-media.mts';

const SHOWN_PATHS = 3;
const OBJECT_ID = /^[0-9a-f]{40,64}$/;

const listed = (paths: readonly string[]): string =>
  `${paths.slice(0, SHOWN_PATHS).join(', ')}${paths.length > SHOWN_PATHS ? ` and ${paths.length - SHOWN_PATHS} more` : ''}`;

/** The paths git ignores and does not track (a capture's tree never records them, ship sends them),
 * or null when git cannot say. */
function ignored(root: string, paths: readonly string[]): string[] | null {
  const specs = paths.map((path) => `:(literal)${path}`);
  const args = ['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--', ...specs];
  const out = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
  return out.status === 0 ? out.stdout.split('\0').filter(Boolean) : null;
}

/** A --pr append's earlier paths it does not send again, each with the blob its PR holds (null: the
 * PR deletes it), as ship's reconcile manifest recorded them for `branch`. */
function shippedBefore(
  root: string,
  branch: string | null,
  paths: readonly string[],
): Map<string, string | null> {
  const recorded = branch ? (loadManifest(root).branches[branch]?.paths ?? []) : [];
  const earlier = recorded.filter((p) => !paths.includes(p.path));
  return new Map(earlier.map((p) => [p.path, p.op === 'delete' ? null : p.blobSha]));
}

/** Each path's blob in `tree` (null: absent, or a name with a newline, which the batch cannot ask
 * for and so never matches a blob), in one git call, or null when git cannot say. */
function blobsAt(root: string, tree: string, paths: readonly string[]): (string | null)[] | null {
  const asked = paths.filter((path) => !path.includes('\n'));
  const input = asked.map((path) => `${tree}:${path}\n`).join('');
  const out = spawnSync('git', ['cat-file', '--batch-check=%(objectname)'], {
    cwd: root,
    input,
    encoding: 'utf8',
  });
  if (out.status !== 0) return null;
  const lines = out.stdout.split('\n');
  const blob = new Map(
    asked.map((path, at) => [path, OBJECT_ID.test(lines[at] ?? '') ? lines[at] : null]),
  );
  return paths.map((path) => blob.get(path) ?? null);
}

/** Where a capture differs from what this ship sends: briefed paths from the working tree `current`,
 * an append's earlier paths from the blob its PR holds; null when there is no tree to compare. */
function captureDrift(
  root: string,
  entry: EvidenceEntry,
  current: string,
  paths: readonly string[],
  before: ReadonlyMap<string, string | null>,
): string[] | null {
  // A manifest is a local file anyone can edit: only a hex tree id may reach a git call.
  if (!entry.tree || !SAFE_TREE.test(entry.tree)) return null;
  const off = drifted(root, entry.tree, current, paths);
  const earlier = [...before.keys()];
  const blobs = earlier.length ? blobsAt(root, entry.tree, earlier) : [];
  if (off === null || blobs === null) return null;
  return [...off, ...earlier.filter((path, at) => blobs[at] !== before.get(path))];
}

/** Each Shown: claim without a passing tagged capture that ran exactly what this ship sends: `paths`
 * as they are now and, for a --pr append to `branch`, the PR's earlier paths, as the upload requires. */
export function shownProblems(
  body: string,
  root: string,
  paths: readonly string[],
  branch: string | null = null,
): string[] {
  const shown = parseClaims(withoutClaimRegions(body)).filter((claim) => hasLine(claim, 'Shown'));
  if (!shown.length || !paths.length) return [];
  // Spelled as git and the reconcile manifest spell them: `./a.ts` is `a.ts`.
  const sent = [...new Set(paths.map((path) => posix.normalize(path)))];
  let entries: EvidenceEntry[];
  try {
    entries = readManifest(evidenceDir(root));
  } catch (error) {
    return [
      `the QA capture manifest cannot be read (${errorMessage(error)}): run \`devkit machine clear\`, then re-run the flows`,
    ];
  }
  // Hashed as the capture was, so a capture of this very content matches; null leaves the upload's
  // own check to decide.
  const current = workingTree(root);
  const unseen = ignored(root, sent);
  const before = shippedBefore(root, branch, sent);
  const drifts = new Map<string, string[] | null>();
  return shown.flatMap((claim) => {
    const tagged = entries.filter(
      (entry) =>
        entry.passed && entry.kind === 'screenshot' && entry.step?.claims.includes(claim.id),
    );
    if (!tagged.length)
      return [
        `${claim.id} says Shown: but no passing QA capture is tagged ${claim.id}: add \`claim: '${claim.id}'\` to the step() that shows it and run \`devkit machine run <flow>\`, or say Not checked: instead`,
      ];
    if (unseen === null)
      return [
        `${claim.id} says Shown: but git could not say which paths this ship sends it ignores, so the capture cannot be matched: re-run the same command`,
      ];
    if (unseen.length)
      return [
        `${claim.id} says Shown: but git ignores ${listed(unseen)}, which this ship sends, so no QA capture can record what ran there: say Not checked: instead`,
      ];
    if (current === null) return [];
    // One comparison per recorded tree, however many claims or stills share it.
    const offs = tagged.map((entry) => {
      const key = entry.tree ?? '';
      if (!drifts.has(key)) drifts.set(key, captureDrift(root, entry, current, sent, before));
      return drifts.get(key) ?? null;
    });
    if (offs.some((off) => off !== null && off.length === 0)) return [];
    const flows = [...new Set(tagged.map((entry) => entry.flow))].join(', ');
    const at = [...new Set(offs.flatMap((off) => off ?? []))];
    const treed = tagged.some((entry) => entry.tree);
    const untreed = tagged.some((entry) => !entry.tree);
    const unread = !treed
      ? 'recorded no tree of the code it ran'
      : untreed
        ? 'recorded no tree of the code it ran, or one this repository cannot read'
        : 'recorded a tree of the code it ran that this repository cannot read (pruned, or from another clone)';
    return [
      at.length
        ? `${claim.id}'s QA capture (${flows}) ran code that differs from what this ship sends at ${listed(at)}: re-run \`devkit machine run\` for it after your last edit`
        : `${claim.id}'s QA capture (${flows}) ${unread}, so it cannot be matched to this ship: re-run \`devkit machine run\` for it`,
    ];
  });
}

/** The body's claims checked before anything is recorded or gated: prints why and returns 1 when
 * they need fixing, else 0. `paths` are the ones this ship sends; `branch` is a --pr append's. */
export function claimsCheck(
  body: string,
  cwd: string,
  paths: readonly string[],
  branch: string | null = null,
): number {
  const config = readClaimsConfig(cwd);
  if (config.problem) console.error(`ship: claims are not required, since ${config.problem}`);
  const problems = [
    ...claimProblems(body, config.require),
    ...shownProblems(body, cwd, paths, branch),
  ];
  if (!problems.length) return 0;
  console.error(
    [
      'ship: the PR body states its changes as claims, and some need fixing first:',
      ...problems.map((problem) => `  - ${problem}`),
      'Nothing was committed, pushed or recorded: fix the body and re-run the same command. The',
      'claims template is in the using-devkit skill.',
    ].join('\n'),
  );
  return 1;
}
