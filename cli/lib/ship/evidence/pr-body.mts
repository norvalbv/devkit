// The PR-body boundary: one bounded gh read and write each. GitHub has no compare-and-set on a body,
// so an edit re-reads after writing and, given a head, refuses once the PR head has moved past it.
import { execFileSync } from 'node:child_process';
import { z } from 'zod';
import {
  carryEvidenceBlock,
  details,
  sectionBegin,
  sectionEnd,
  sectionOf,
  withSection,
} from './block.mts';
import { refreshClaims } from './claim-regions/regions.mts';

const GH_TIMEOUT_MS = 60_000;
/** Uploads of a few MB each can take a while on a slow link; this bounds one `--attach` call. */
const ATTACH_TIMEOUT_MS = 300_000;
const ATTEMPTS = 3;

const pullSchema = z.object({
  title: z.string().optional(),
  body: z.string(),
  headRefOid: z.string(),
  baseRefOid: z.string(),
});
export type PullState = z.infer<typeof pullSchema>;

export type PublishResult = 'written' | 'unchanged' | 'head-moved' | 'contended';

export function readPull(repo: string, pr: string): PullState {
  const json = execFileSync(
    'gh',
    ['pr', 'view', pr, '--repo', repo, '--json', 'title,body,headRefOid,baseRefOid'],
    { encoding: 'utf8', timeout: GH_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 },
  );
  return pullSchema.parse(JSON.parse(json));
}

export function writeBody(repo: string, pr: string, body: string): void {
  execFileSync('gh', ['pr', 'edit', pr, '--repo', repo, '--body-file', '-'], {
    input: body,
    timeout: GH_TIMEOUT_MS,
    stdio: ['pipe', 'ignore', 'pipe'],
  });
}

/** One body write from `<dir>/body.md` that uploads `files` (names inside `dir`). gh 2.102 resolves
 * a `![…](./<file>)` ref from its working directory, so it runs in `dir` and rewrites each in place. */
export function writeBodyAttaching(repo: string, pr: string, dir: string, files: string[]): void {
  const attach = files.flatMap((file) => ['--attach', file]);
  try {
    execFileSync('gh', ['pr', 'edit', pr, '--repo', repo, '--body-file', 'body.md', ...attach], {
      cwd: dir,
      timeout: ATTACH_TIMEOUT_MS,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
  } catch {
    // A partial failure still writes the body; the caller settles from what GitHub holds.
  }
}

/** GitHub refuses a body over 65,536 characters; the margin covers what a UTF-16 count misses. */
export const BODY_LIMIT = 65_000;
const NOTES = 'notes';
const TRIMMED_NOTES = [
  sectionBegin(NOTES),
  ...details("💬 <b>Reviewer notes</b> · left out: the PR body reached GitHub's size limit", [
    "Each ship's log still lists them.",
  ]),
  sectionEnd(NOTES),
].join('\n');

/** What a write puts on the PR: `body` with each claim's evidence region refreshed, made to fit
 * GitHub's limit by leaving out the reviewer notes, then by shortening the claim regions. */
export function finalBody(body: string, head: string | null): string {
  const full = refreshClaims(body, head);
  if (full.length <= BODY_LIMIT) return full;
  const lean = sectionOf(NOTES, full) ? withSection(NOTES, full, TRIMMED_NOTES) : full;
  if (lean.length <= BODY_LIMIT) return lean;
  const compact = refreshClaims(lean, head, true);
  if (compact.length <= BODY_LIMIT) return compact;
  throw new Error(
    `the PR body is ${compact.length} characters even with devkit's own sections shortened, over GitHub's 65,536 limit: shorten the description`,
  );
}

/** Rewrite the body from a fresh read each attempt; `edit` returns null once the head has moved. */
function rewriteBody(
  repo: string,
  pr: string,
  edit: (pull: PullState) => string | null,
): PublishResult {
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    const pull = readPull(repo, pr);
    const edited = edit(pull);
    if (edited === null) return 'head-moved';
    const next = finalBody(edited, pull.headRefOid);
    if (next === pull.body) return 'unchanged';
    writeBody(repo, pr, next);
    if (readPull(repo, pr).body.trimEnd() === next.trimEnd()) return 'written';
  }
  return 'contended';
}

/** Apply `edit` to the PR body while its head is still `head` (null: any head); retried, bounded. */
export function publishBody(
  repo: string,
  pr: string,
  head: string | null,
  edit: (body: string) => string,
): PublishResult {
  return rewriteBody(repo, pr, (pull) =>
    head === null || pull.headRefOid === head ? edit(pull.body) : null,
  );
}

/** Replace the caller-authored text and keep the PR's evidence block; a failed read writes nothing. */
export function replaceCallerText(repo: string, pr: string, caller: string): PublishResult {
  return rewriteBody(repo, pr, (pull) => carryEvidenceBlock(caller, pull.body));
}
