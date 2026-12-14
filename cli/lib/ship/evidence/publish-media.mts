/** Ship's QA-capture step, run after the PR exists: attach the apt part of the source checkout's
 * `devkit machine` capture to the PR. A capture goes to one PR only, and only if it ran that PR's code. */
import { execFileSync, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, extname, join } from 'node:path';
import { z } from 'zod';
import { resolveGuardConfig } from '../../../../gate-engine/config.mts';
import { uiPathReason } from '../../../../gate-engine/ui-evidence/check.mts';
import { artifactsDir, isImageFile } from '../../baseline-status/regression/artifacts.mts';
import { sha256 } from '../../fs-helpers.mts';
import { readMachineConfig } from '../../machine/config.mts';
import { type EvidenceEntry, evidenceDir, readManifest } from '../../machine/manifest.mts';
import { withProcessLock } from '../../../../gate-engine/judge/process/process-lock.mts';
import { sectionOf, withoutClaimRegions } from './block.mts';
import { parseClaims } from './claims.mts';
import {
  type Ineligible,
  type MediaPlan,
  mediaUrls,
  planMedia,
  RENDER_FILE,
  RENDERS,
  type RenderPair,
  renderQaSection,
  renderRendersSection,
  shortSha,
  uploadedMedia,
  withQaSection,
  withRendersSection,
} from './media.mts';
import { finalBody, readPull, writeBody, writeBodyAttaching } from './pr-body.mts';

export interface MediaArgs {
  source: string;
  repo: string;
  pr: string;
  head: string;
}

/** What a publish did: files uploaded now, already in the PR, or apt but still not in it (not sent,
 * or the upload failed), plus every note it recorded. */
export interface MediaResult {
  attached: string[];
  present: string[];
  missing: string[];
  notes: string[];
}

export interface PublishOptions {
  /** Write the PR only when a capture would be in it, never a section of notes alone. */
  picksOnly?: boolean;
}

/** Ship's evidence step and `devkit machine attach` both rewrite a PR's body and uploads.json; one
 * lock per PR, in the repo's common git dir, serializes them. */
/** The repository's own git dir, shared by its worktrees and private to the user who owns it. */
const commonDir = (checkout: string): string =>
  execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
    cwd: checkout,
    encoding: 'utf8',
  }).trim();

export function withPrEvidenceLock<T>(
  checkout: string,
  target: Pick<MediaArgs, 'repo' | 'pr'>,
  fn: () => T,
  waitMs: number,
): T {
  const lock = join(
    commonDir(checkout),
    'devkit',
    'pr-evidence',
    `${target.repo.replace('/', '--')}-${target.pr}`,
  );
  mkdirSync(dirname(lock), { recursive: true });
  return withProcessLock(lock, fn, { label: `PR #${target.pr} evidence`, waitMs });
}

const uploadsSchema = z.record(z.string(), z.string());
const uploadsFile = (dir: string) => join(dir, 'uploads.json');

/** Which PR each capture (by sha256) was attached to; captures belong to one PR only. */
function readUploads(dir: string): Record<string, string> {
  try {
    return uploadsSchema.parse(JSON.parse(readFileSync(uploadsFile(dir), 'utf8')));
  } catch {
    return {};
  }
}

function recordUploads(dir: string, entries: EvidenceEntry[], pr: string): void {
  const record = () => {
    const next = { ...readUploads(dir), ...Object.fromEntries(entries.map((e) => [e.sha256, pr])) };
    writeFileSync(uploadsFile(dir), `${JSON.stringify(next, null, 2)}\n`);
  };
  withProcessLock(join(dir, 'uploads.lock'), record, { label: 'evidence uploads' });
}

function changedPaths(root: string, base: string, head: string): string[] {
  const out = execFileSync('git', ['diff', '--name-only', '-z', `${base}...${head}`], {
    cwd: root,
    encoding: 'utf8',
  });
  return out.split('\0').filter(Boolean);
}

/** The PR's paths where the captured working tree differs from the shipped commit (none: the
 * recording shows this PR's code), or null when that cannot be read. */
function drifted(
  root: string,
  tree: string | null,
  head: string,
  paths: string[],
): string[] | null {
  if (!tree || paths.length === 0) return null;
  const specs = paths.map((path) => `:(literal)${path}`);
  const diff = ['diff', '--name-only', '-z', tree, head, '--', ...specs];
  const out = spawnSync('git', diff, { cwd: root, encoding: 'utf8' });
  return out.status === 0 ? out.stdout.split('\0').filter(Boolean) : null;
}

const listed = (paths: string[]): string =>
  `${paths
    .slice(0, 3)
    .map((path) => `\`${path}\``)
    .join(', ')}${paths.length > 3 ? ` +${paths.length - 3} more` : ''}`;

function driftNote(off: string[] | null): string | null {
  if (off === null) return 'it ran different code than this PR ships; rerun `devkit machine run`';
  if (off.length === 0) return null;
  return `it ran different code than this PR ships at ${listed(off)}; bring those to the PR head, then rerun the flow`;
}

/** A manifest is a local file anyone can edit: only a plain file name inside the evidence dir, and a
 * hex tree id (never an option git would parse), may reach the copy, the git call and the upload. */
const SAFE_FILE = /^(?!\.\.?$)[A-Za-z0-9._-]+$/;
const SAFE_TREE = /^[0-9a-f]{40,64}$/;

function eligibility(
  root: string,
  head: string,
  paths: string[],
  pr: string,
  dir: string,
): Ineligible {
  const uploads = readUploads(dir);
  const ran = new Map<string | null, string | null>();
  return (entry) => {
    if (!SAFE_FILE.test(entry.file) || (entry.tree !== null && !SAFE_TREE.test(entry.tree)))
      return 'its manifest entry is not one `devkit machine run` writes';
    if (!existsSync(join(dir, entry.file)) || sha256(join(dir, entry.file)) !== entry.sha256)
      return 'its file changed or went missing after it was captured; rerun the flow';
    const elsewhere = uploads[entry.sha256];
    if (elsewhere && elsewhere !== pr) return `it is already attached to ${elsewhere}`;
    if (!ran.has(entry.tree))
      ran.set(entry.tree, driftNote(drifted(root, entry.tree, head, paths)));
    return ran.get(entry.tree) ?? null;
  };
}

const ghCanAttach = (): boolean =>
  (spawnSync('gh', ['pr', 'edit', '--help'], { encoding: 'utf8' }).stdout ?? '').includes(
    '--attach',
  );

function captures(dir: string): EvidenceEntry[] {
  try {
    return readManifest(dir);
  } catch {
    return [];
  }
}

/** Copy each new capture into `staging` under a space-free name and point its ref there. */
function stage(
  dir: string,
  staging: string,
  fresh: EvidenceEntry[],
  refs: Map<string, string>,
): string[] {
  return fresh.map((entry) => {
    const name = `${shortSha(entry)}${extname(entry.file)}`;
    copyFileSync(join(dir, entry.file), join(staging, name));
    if (sha256(join(staging, name)) !== entry.sha256)
      throw new Error(`${entry.file} changed while it was being staged; rerun the flow`);
    refs.set(shortSha(entry), `./${name}`);
    return name;
  });
}

const uploadFailed = (entry: EvidenceEntry): string => `\`${entry.file}\`: upload failed`;

/** One gh call attaches every new file; the section is then settled from what GitHub holds, so a
 * failed upload is named rather than left as a dead link. Returns the captures that failed. */
function attachFresh(
  args: MediaArgs,
  /** Already through finalBody, so the upload is the first thing that can fail here. */
  body: string,
  staging: string,
  files: string[],
  plan: MediaPlan,
): EvidenceEntry[] {
  const { repo, pr } = args;
  writeFileSync(join(staging, 'body.md'), body);
  writeBodyAttaching(repo, pr, staging, files);
  const after = readPull(repo, pr);
  const urls = uploadedMedia(after.body);
  const failed = plan.picks.filter((entry) => !urls.has(shortSha(entry)));
  const notes = [...plan.notes, ...failed.map(uploadFailed)];
  const settled = finalBody(
    withQaSection(after.body, renderQaSection({ picks: plan.picks, notes }, urls)),
    args.head,
  );
  if (settled !== after.body) writeBody(repo, pr, settled);
  console.error(
    `evidence: QA capture attached${failed.length ? ` (${failed.length} upload(s) failed)` : ''}`,
  );
  return failed;
}

/** A capture already sent to this PR but missing from its body failed then. Uploads are public and
 * irreversible, so it is named and never sent again. */
function withoutRetries(
  plan: MediaPlan,
  refs: ReadonlyMap<string, string>,
  uploads: Record<string, string>,
  pr: string,
): MediaPlan {
  const failed = plan.picks.filter((e) => !refs.has(shortSha(e)) && uploads[e.sha256] === pr);
  const note = (e: EvidenceEntry) =>
    `\`${e.file}\`: its upload failed on an earlier ship and is never retried; rerun the flow`;
  const picks = plan.picks.filter((entry) => !failed.includes(entry));
  return { picks, notes: [...plan.notes, ...failed.map(note)] };
}

interface Planned {
  body: string;
  dir: string;
  prUrl: string;
  plan: MediaPlan;
}

/** What this PR should show, or null when the PR moved on or there is nothing to say. */
function planFor({ source, repo, pr, head }: MediaArgs): Planned | null {
  const pull = readPull(repo, pr);
  const dir = evidenceDir(source);
  const entries = captures(dir);
  const recipe = readMachineConfig(source).command !== undefined;
  if (pull.headRefOid !== head || (entries.length === 0 && !recipe)) return null;
  const prUrl = `https://github.com/${repo}/pull/${pr}`;
  const paths = changedPaths(source, pull.baseRefOid, head);
  const reason = recipe ? uiPathReason(paths, resolveGuardConfig(source).uiEvidence.paths) : null;
  const plan = planMedia(entries, eligibility(source, head, paths, prUrl, dir), reason);
  const empty = plan.picks.length === 0 && plan.notes.length === 0;
  return empty ? null : { body: pull.body, dir, prUrl, plan };
}

/** Attach the apt capture to the PR; null when the PR moved on or there was nothing to say. */
export function publishMedia(args: MediaArgs, options: PublishOptions = {}): MediaResult | null {
  const planned = planFor(args);
  if (!planned) return null;
  const { body: current, dir, prUrl } = planned;
  const refs = uploadedMedia(current);
  const plan = withoutRetries(planned.plan, refs, readUploads(dir), prUrl);
  const fresh = plan.picks.filter((entry) => !refs.has(shortSha(entry)));
  const present = plan.picks.filter((entry) => refs.has(shortSha(entry))).map((e) => e.file);
  // A capture whose upload failed earlier is still apt, and still not in the PR.
  const dropped = planned.plan.picks.filter((entry) => !plan.picks.includes(entry));
  const result: MediaResult = { attached: [], present, missing: [], notes: plan.notes };
  result.missing = dropped.map((entry) => entry.file);
  const unsent = [...result.missing, ...fresh.map((entry) => entry.file)];
  if (options.picksOnly && plan.picks.length === 0) return result;
  if (fresh.length === 0) {
    const body = finalBody(withQaSection(current, renderQaSection(plan, refs)), args.head);
    if (body !== current) writeBody(args.repo, args.pr, body);
    recordUploads(dir, plan.picks, prUrl);
    return result;
  }
  if (!ghCanAttach()) {
    const note = 'the QA capture needs gh 2.99 or newer (`gh pr edit --attach`); upgrade gh';
    console.error(`evidence: ${note}`);
    return { ...result, missing: unsent, notes: [...plan.notes, note] };
  }
  const staging = mkdtempSync(join(tmpdir(), 'devkit-qa-'));
  try {
    const files = stage(dir, staging, fresh, refs);
    // Read again just before the upload: the PATCH replaces whatever a reviewer or bot wrote since.
    const latest = readPull(args.repo, args.pr);
    if (latest.headRefOid !== args.head)
      return { ...result, missing: unsent, notes: [...plan.notes, 'the PR head moved; rerun'] };
    console.error(
      `evidence: attaching ${files.length} QA capture file(s): ${fresh.map((e) => e.file).join(', ')}`,
    );
    // Fitted first: a body that cannot be written must not leave its captures recorded as sent.
    const body = finalBody(withQaSection(latest.body, renderQaSection(plan, refs)), args.head);
    // Recorded before the upload, so a failed or interrupted one is never sent twice.
    recordUploads(dir, fresh, prUrl);
    const failed = attachFresh(args, body, staging, files, plan);
    const attached = fresh.filter((entry) => !failed.includes(entry)).map((e) => e.file);
    const notes = [...plan.notes, ...failed.map(uploadFailed)];
    return { attached, present, missing: [...result.missing, ...failed.map((e) => e.file)], notes };
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

// Claim renders: images a capture's red and green runs wrote, uploaded by a step of their own so a
// slow upload can never push the regression step past its bound.

const MAX_RENDER_FILES = 12;
const RENDER_CAP = 10 * 1024 * 1024;

/** Where the regression step leaves one PR head's renders for the renders step to upload. */
export const rendersHandoff = (checkout: string, repo: string, pr: string, head: string): string =>
  join(
    commonDir(checkout),
    'devkit',
    'renders',
    `${repo.replace('/', '--')}-${pr}-${head.slice(0, 12)}`,
  );

/** Whether `path` is a real file (or directory), never a symlink to one. */
const plainEntry = (path: string, kind: 'file' | 'dir'): boolean => {
  const stat = existsSync(path) ? lstatSync(path) : null;
  return stat !== null && (kind === 'file' ? stat.isFile() : stat.isDirectory());
};

/** Whether `dir` is a real directory this user owns that no one else can write into: renders are
 * uploaded publicly, so a directory another user could plant files in is never read. */
function ownDir(dir: string): boolean {
  if (!plainEntry(dir, 'dir')) return false;
  const stat = lstatSync(dir);
  const uid = process.getuid?.();
  return (uid === undefined || stat.uid === uid) && (stat.mode & 0o022) === 0;
}

/** Copy each run's claim-named images out of a capture's evidence dir, which ship deletes. A
 * symlink is never followed: only a file the run wrote itself can be uploaded. */
export function handOffRenders(evidenceDir: string, handoff: string): number {
  rmSync(handoff, { recursive: true, force: true });
  let copied = 0;
  for (const run of ['red', 'green']) {
    const from = artifactsDir(evidenceDir, run);
    if (!plainEntry(from, 'dir')) continue;
    for (const name of readdirSync(from).sort()) {
      if (!RENDER_FILE.test(name) || !plainEntry(join(from, name), 'file')) continue;
      mkdirSync(join(handoff, run), { recursive: true, mode: 0o700 });
      copyFileSync(join(from, name), join(handoff, run, name));
      copied += 1;
    }
  }
  return copied;
}

interface RenderFile {
  path: string;
  sha: string;
  bytes: number;
}

const claimNumber = (name: string): number => Number(RENDER_FILE.exec(name)?.[1].slice(1) ?? 0);

/** The pairs this PR shows, the distinct files they need, and why anything was left out: a render
 * whose claim the body does not make, a file over the size limit, or one past the file limit. */
function planRenders(handoff: string, claims: ReadonlySet<string>) {
  const notes: string[] = [];
  const files = new Map<string, RenderFile>();
  const side = (run: string, name: string): RenderPair['before'] => {
    const path = join(handoff, run, name);
    if (!plainEntry(path, 'file')) return null;
    const bytes = lstatSync(path).size;
    const sha = sha256(path).slice(0, 12);
    const left = !isImageFile(path)
      ? 'not an image file'
      : bytes > RENDER_CAP
        ? 'over the 10 MB limit'
        : !files.has(sha) && files.size >= MAX_RENDER_FILES
          ? `over ${MAX_RENDER_FILES} files`
          : null;
    // A file left out still has a side, saying why, so its claim never reads it as never written.
    if (left) {
      notes.push(`\`${run}/${name}\`: not uploaded, ${left}`);
      return { sha, bytes, left };
    }
    files.set(sha, { path, sha, bytes });
    return { sha, bytes };
  };
  const names = [
    ...new Set(
      ['red', 'green'].flatMap((run) =>
        plainEntry(join(handoff, run), 'dir') ? readdirSync(join(handoff, run)) : [],
      ),
    ),
  ].sort((a, b) => claimNumber(a) - claimNumber(b) || a.localeCompare(b));
  const pairs: RenderPair[] = [];
  for (const name of names) {
    const claim = RENDER_FILE.exec(name)?.[1];
    if (!claim) continue;
    if (!claims.has(claim)) {
      notes.push(`\`${name}\`: not uploaded, the PR body makes no claim ${claim}`);
      continue;
    }
    const before = side('red', name);
    const after = side('green', name);
    if (before || after) pairs.push({ name, claim, before, after });
  }
  return { pairs, files: [...files.values()], notes };
}

export interface RenderArgs {
  repo: string;
  pr: string;
  head: string;
  handoff: string;
}

/** Put the handed-off renders in the PR's renders section, uploading the files GitHub lacks in one
 * gh call; returns what happened, one line each. A failed upload is named, never retried here. */
export function publishRenders({ repo, pr, head, handoff }: RenderArgs): string[] {
  if (!existsSync(handoff)) return [];
  if (!ownDir(handoff))
    return [`${handoff} is not this user's own private directory; nothing was uploaded`];
  const pull = readPull(repo, pr);
  if (pull.headRefOid !== head) return ['the PR head moved; the renders were not uploaded'];
  const claims = new Set(parseClaims(withoutClaimRegions(pull.body)).map((claim) => claim.id));
  const { pairs, files, notes } = planRenders(handoff, claims);
  if (!pairs.length && !notes.length) return [];
  const existing = mediaUrls(sectionOf(RENDERS, pull.body));
  const fresh = files.filter((file) => !existing.has(file.sha));
  // A side whose file did not reach the PR says why, so its claim never reads it as pending.
  const marked = (missing: ReadonlySet<string>, why: string): RenderPair[] =>
    pairs.map((pair) => {
      const mark = (side: RenderPair['before']) =>
        side && !side.left && missing.has(side.sha) ? { ...side, left: why } : side;
      return { ...pair, before: mark(pair.before), after: mark(pair.after) };
    });
  const section = (refs: ReadonlyMap<string, string>, extra: string[] = [], shown = pairs) =>
    renderRendersSection(shown, refs, [...notes, ...extra]);
  if (!fresh.length || !ghCanAttach()) {
    const unsent = fresh.length
      ? ['the renders need gh 2.99 or newer (`gh pr edit --attach`)']
      : [];
    const shown = marked(new Set(fresh.map((file) => file.sha)), 'it needs gh 2.99 or newer');
    const body = finalBody(withRendersSection(pull.body, section(existing, unsent, shown)), head);
    if (body !== pull.body) writeBody(repo, pr, body);
    return [...notes, ...unsent];
  }
  const staging = mkdtempSync(join(tmpdir(), 'devkit-renders-'));
  try {
    const refs = new Map(existing);
    const names = fresh.map((file) => {
      const name = `${file.sha}${extname(file.path)}`;
      copyFileSync(file.path, join(staging, name));
      refs.set(file.sha, `./${name}`);
      return name;
    });
    const latest = readPull(repo, pr);
    if (latest.headRefOid !== head) return ['the PR head moved; the renders were not uploaded'];
    writeFileSync(
      join(staging, 'body.md'),
      finalBody(withRendersSection(latest.body, section(refs)), head),
    );
    writeBodyAttaching(repo, pr, staging, names);
    const after = readPull(repo, pr);
    const urls = mediaUrls(sectionOf(RENDERS, after.body));
    const lost = fresh.filter((file) => !urls.has(file.sha));
    const failed = lost.map((file) => `\`${file.sha}\`: upload failed`);
    const shown = marked(new Set(lost.map((file) => file.sha)), 'its upload failed');
    const settled = finalBody(withRendersSection(after.body, section(urls, failed, shown)), head);
    if (settled !== after.body) writeBody(repo, pr, settled);
    return [
      `uploaded ${fresh.length - failed.length} of ${fresh.length} render file(s)`,
      ...notes,
      ...failed,
    ];
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}
