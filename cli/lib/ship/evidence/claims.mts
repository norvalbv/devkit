// A PR body's `### C1 · <what changed>` claims: parsed, checked before any gate, and the per-test
// results their evidence regions read (the regions are drawn in claim-regions/regions.mts).
import { fromMarkdown } from 'mdast-util-from-markdown';
import { z } from 'zod';
import type {
  RegressionEvidence,
  RegressionTestResult,
} from '../../baseline-status/regression/evidence.mts';
import { blockSpan, commentLine, readCommentJson, withoutClaimRegions } from './block.mts';

/** The lines a claim may carry under its heading, in the order the template lists them. */
const LABELS = ['Code', 'Why', 'Tests', 'Shown', 'Not checked', 'Decide'] as const;
export type Label = (typeof LABELS)[number];
/** A claim says how it is shown, or what was not checked, on at least one of these. */
const EVIDENCE_LABELS: readonly Label[] = ['Tests', 'Shown', 'Not checked'];

const HEADING = /^#{3}[ \t]+(C[1-9]\d{0,2})[ \t]*[·:—–-][ \t]*(.*?)[ \t]*#*[ \t]*$/;
const LINE = new RegExp(`^(?:[-*+][ \\t]+)?(${LABELS.join('|')}):[ \\t]*(.*)$`, 'i');
/** `` `file` `` or `` `file` › "test name" `` (also `>` or `::` between them). */
const TEST_REF = /`([^`]+)`(?:[ \t]*(?:›|>|::)[ \t]*"([^"]+)")?/;
const TEST_REFS = new RegExp(TEST_REF.source, 'g');
const LIST_ITEM = /^[ \t]*[-*+][ \t]+/;
/** A `›` not followed by a whole quoted name (unquoted, or never closed) would be dropped, leaving
 * the ref to name every test in its file. */
const INCOMPLETE_NAME = /`[^`]+`[ \t]*(?:›|>|::)(?![ \t]*"[^"]+")/;
/** A devkit-owned HTML comment ends a claim: what follows is devkit's, not the claim's. */
const DEVKIT_HTML = /^<!-- devkit:/;

/** A test a claim names: a whole file, or one test in it by full name or own title. */
export interface TestRef {
  file: string;
  name: string | null;
}

export interface Claim {
  id: string;
  title: string;
  /** The heading names code (a code span), which the template puts on the Code: line instead. */
  namesCode: boolean;
  lines: { label: Label; text: string }[];
  tests: TestRef[];
  /** Offset where the claim's heading starts: the at-a-glance table goes above the first. */
  start: number;
  /** Offset where the claim's own text ends: its evidence region goes right after it. */
  end: number;
}

type Node = ReturnType<typeof fromMarkdown>['children'][number];

const hasCode = (node: Node | { type: string; children?: readonly Node[] }): boolean =>
  node.type === 'inlineCode' ||
  ('children' in node && Array.isArray(node.children) && node.children.some(hasCode));

const label = (text: string): Label =>
  LABELS.find((known) => known.toLowerCase() === text.toLowerCase()) ?? 'Code';

/** The claims in `body` (devkit's own regions removed first), in the order they appear. */
export function parseClaims(body: string): Claim[] {
  const block = blockSpan(body);
  const claims: Claim[] = [];
  let open: Claim | null = null;
  for (const node of fromMarkdown(body).children) {
    const start = node.position?.start.offset ?? 0;
    const end = node.position?.end.offset ?? start;
    if (block && start >= block.start && start < block.end) {
      open = null;
      continue;
    }
    if (node.type === 'heading' && node.depth <= 3) {
      const match = node.depth === 3 ? HEADING.exec(body.slice(start, end)) : null;
      open = match
        ? {
            id: match[1],
            title: match[2],
            namesCode: hasCode(node),
            lines: [],
            tests: [],
            start,
            end,
          }
        : null;
      if (open) claims.push(open);
      continue;
    }
    if (!open) continue;
    if (node.type === 'html' && DEVKIT_HTML.test(node.value)) {
      open = null;
      continue;
    }
    open.end = end;
    if (node.type === 'code') continue;
    for (const row of body.slice(start, end).split(/\r?\n/)) {
      const match = LINE.exec(row.trim());
      const last = open.lines.at(-1);
      // A Tests: line may list its tests as items on the rows below it.
      const item = !match && last?.label === 'Tests' && LIST_ITEM.test(row) ? row.trim() : null;
      if (!match && item === null) continue;
      const line = match ? { label: label(match[1]), text: match[2] } : null;
      if (line) open.lines.push(line);
      else if (last) last.text = `${last.text} ${item}`.trim();
      const refs = line ? (line.label === 'Tests' ? line.text : '') : (item ?? '');
      for (const ref of refs.matchAll(TEST_REFS))
        open.tests.push({ file: ref[1].trim(), name: ref[2]?.trim() ?? null });
    }
  }
  return claims;
}

export const hasLine = (claim: Claim, wanted: Label): boolean =>
  claim.lines.some((line) => line.label === wanted);

/** What is wrong with `body`'s claims; with `require`, a body without one is wrong too. */
export function claimProblems(body: string, require: boolean): string[] {
  const claims = parseClaims(withoutClaimRegions(body));
  if (!claims.length)
    return require
      ? [
          'the PR body has no claims: write each change as `### C1 · <what changed, in product terms>` with a Tests:, Shown: or Not checked: line under it (the template is in the using-devkit skill)',
        ]
      : [];
  const seen = new Set<string>();
  return claims.flatMap((claim) => {
    const problems: string[] = [];
    const { id } = claim;
    if (seen.has(id)) problems.push(`${id} is used by two claims: number each claim once`);
    seen.add(id);
    if (!claim.title) problems.push(`${id}'s heading says nothing after its id`);
    if (claim.namesCode)
      problems.push(
        `${id}'s heading names code: keep it to what changed for a user or caller, and put code names on its Code: line`,
      );
    if (!EVIDENCE_LABELS.some((wanted) => hasLine(claim, wanted)))
      problems.push(
        `${id} has no Tests:, Shown: or Not checked: line: say how it is shown, or what you did not check`,
      );
    if (claim.lines.some((line) => line.label === 'Tests' && INCOMPLETE_NAME.test(line.text)))
      problems.push(
        `${id}'s Tests: line names a test without a complete quoted name: write \`file\` › "test name"`,
      );
    if (claim.lines.some((line) => line.label === 'Tests' && !TEST_REF.test(line.text)))
      problems.push(
        `${id}'s Tests: line names no test: write \`path/to/file.test.ts\` › "test name"`,
      );
    return problems;
  });
}

// ---------------------------------------------------------------------------------------------
// The per-test results a claim's region reads, stored as a data line in the evidence block.

const TESTS_OPEN = '<!-- devkit:evidence:tests ';
const status = z.enum(['passed', 'failed', 'skipped']);
const storedSchema = z.strictObject({
  head: z.string(),
  files: z.array(z.string()),
  /** Files that did not load on red: their tests have no red outcome. */
  redNotLoaded: z.array(z.string()),
  tests: z.array(
    z.strictObject({
      file: z.number().int().nonnegative(),
      name: z.string(),
      title: z.string().optional(),
      red: status.nullable(),
      green: status.nullable(),
      message: z.string().optional(),
    }),
  ),
  omitted: z.number().int().nonnegative(),
});
type Stored = z.infer<typeof storedSchema>;
/** The per-test results a PR body's evidence block stores, for the claims that name them. */
export type StoredTests = Stored;

/** The stored per-test results in an evidence block's text, or null when it holds none. */
export const storedTests = (block: string | null): StoredTests | null =>
  readCommentJson(block, TESTS_OPEN, storedSchema);

/** The stored list stays small: a claim names a handful of tests, and the body has a size limit. */
const MAX_STORED_TESTS = 120;
const MAX_STORED_CHARS = 12_000;
const MAX_MESSAGE_CHARS = 200;
const CHECKOUT = /^<checkout>\//;

/** A test's identity across red and green: its file and exact full name, never the bounded one. */
const testKey = (result: RegressionTestResult): string => `${result.file}\0${result.fullName}`;

/** Whether `ref` names `result`: the same file (or one ending in it) and, when given, its full
 * name, its describe path, or its own title. */
export function namesTest(
  ref: TestRef,
  result: { file: string; name: string; title?: string },
): boolean {
  const sameFile = result.file === ref.file || result.file.endsWith(`/${ref.file}`);
  if (!sameFile) return false;
  if (ref.name === null) return true;
  return ref.name === result.name || ref.name === result.title;
}

/** The data line for `evidence`'s tests: the ones `claims` name first, then those that went from
 * red to green, then the rest, until the line's limits. Null when the run kept no results. */
export function testsDataLine(
  evidence: RegressionEvidence | null,
  head: string,
  claims: readonly Claim[],
): string | null {
  if (!evidence) return null;
  const green = new Map(evidence.green.results.map((result) => [testKey(result), result]));
  const red = new Map(evidence.red.results.map((result) => [testKey(result), result]));
  const all = [...new Map([...red, ...green]).values()];
  const refs = claims.flatMap((claim) => claim.tests);
  const rank = (result: RegressionTestResult): number => {
    const key = testKey(result);
    if (refs.some((ref) => namesTest(ref, { ...result, title: result.path?.at(-1) }))) return 0;
    return red.get(key)?.status === 'failed' && green.get(key)?.status === 'passed' ? 1 : 2;
  };
  const files: string[] = [];
  const stored: Stored = {
    head,
    files,
    redNotLoaded: evidence.red.fileErrors.map((error) => error.fullName.replace(CHECKOUT, '')),
    tests: [],
    omitted: evidence.red.resultsOmitted + evidence.green.resultsOmitted,
  };
  for (const result of [...all].sort((a, b) => rank(a) - rank(b))) {
    const key = testKey(result);
    const before = red.get(key);
    const after = green.get(key);
    const known = files.indexOf(result.file);
    const entry: Stored['tests'][number] = {
      file: known >= 0 ? known : files.length,
      name: result.name,
      red: before?.status ?? null,
      green: after?.status ?? null,
    };
    const title = result.path?.at(-1);
    if (title && title !== result.name) entry.title = title;
    // A test failing on the head is shown with the head's own failure, never the base's.
    const message = after?.status === 'failed' ? after.message : before?.message;
    if (message) entry.message = message.slice(0, MAX_MESSAGE_CHARS);
    // Measured as written, escapes included, and a file joins the table only with a test kept.
    const candidate = {
      ...stored,
      files: known >= 0 ? files : [...files, result.file],
      tests: [...stored.tests, entry],
    };
    if (
      stored.tests.length >= MAX_STORED_TESTS ||
      // Headroom for `omitted`, which later omissions can still grow by a digit or two.
      commentLine(TESTS_OPEN, candidate).length > MAX_STORED_CHARS - 16
    ) {
      stored.omitted += 1;
      continue;
    }
    if (known < 0) files.push(result.file);
    stored.tests.push(entry);
  }
  return commentLine(TESTS_OPEN, stored);
}
