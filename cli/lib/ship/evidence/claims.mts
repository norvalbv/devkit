// A PR body's `### C1 · <what changed>` claims: checked before any gate, each with a devkit-written
// region under it showing only that claim's evidence (its tests on red and green, its QA stills).
import { fromMarkdown } from 'mdast-util-from-markdown';
import { z } from 'zod';
import type {
  RegressionEvidence,
  RegressionTestResult,
} from '../../baseline-status/regression/evidence.mts';
import { codeSpan } from '../../baseline-status/regression/markdown.mts';
import {
  blockSpan,
  claimRegionBegin,
  claimRegionEnd,
  commentLine,
  plain,
  readCommentJson,
  readEvidenceBlock,
  withoutClaimRegions,
} from './block.mts';
import {
  inlineText,
  type ShownRender,
  shownRenders,
  shownTexts,
  type TextRender,
  textState,
  type TaggedStill,
  taggedStills,
} from './media.mts';

/** The lines a claim may carry under its heading, in the order the template lists them. */
const LABELS = ['Code', 'Why', 'Tests', 'Shown', 'Not checked', 'Decide'] as const;
type Label = (typeof LABELS)[number];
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
        ? { id: match[1], title: match[2], namesCode: hasCode(node), lines: [], tests: [], end }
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

const has = (claim: Claim, wanted: Label): boolean =>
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
    if (!EVIDENCE_LABELS.some((wanted) => has(claim, wanted)))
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

/** The stored list stays small: a claim names a handful of tests, and the body has a size limit. */
const MAX_STORED_TESTS = 120;
const MAX_STORED_CHARS = 12_000;
const MAX_MESSAGE_CHARS = 200;
const CHECKOUT = /^<checkout>\//;

/** A test's identity across red and green: its file and exact full name, never the bounded one. */
const testKey = (result: RegressionTestResult): string => `${result.file}\0${result.fullName}`;

/** Whether `ref` names `result`: the same file (or one ending in it) and, when given, its full
 * name, its describe path, or its own title. */
function names(ref: TestRef, result: { file: string; name: string; title?: string }): boolean {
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
    if (refs.some((ref) => names(ref, { ...result, title: result.path?.at(-1) }))) return 0;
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

// ---------------------------------------------------------------------------------------------
// Each claim's region.

interface ClaimData {
  head: string | null;
  stored: Stored | null;
  outcome: ReturnType<typeof readEvidenceBlock>;
  stills: TaggedStill[];
  renders: ShownRender[];
  texts: TextRender[];
}

function claimData(body: string, head: string | null): ClaimData {
  const span = blockSpan(body);
  const block = span ? body.slice(span.start, span.end) : null;
  return {
    head,
    stored: readCommentJson(block, TESTS_OPEN, storedSchema),
    outcome: readEvidenceBlock(body, head ?? ''),
    stills: taggedStills(body),
    renders: shownRenders(body),
    texts: shownTexts(body),
  };
}

const short = (sha: string): string => `\`${sha.slice(0, 12)}\``;
const SHOWN_TESTS = 4;
const SHOWN_STILLS = 2;
const clip = (text: string, limit: number): string =>
  text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
const span = (text: string): string => codeSpan(clip(text.replace(/\s+/g, ' ').trim(), 160));

/** The tests line(s) of a claim's region: how the tests it names ran on red and on green. */
function testLines(claim: Claim, data: ClaimData, compact: boolean): string[] {
  const { stored, outcome } = data;
  if (!stored) {
    const why = !outcome
      ? 'ship has not recorded a red/green run for this PR'
      : outcome.status === 'not-run'
        ? `not run${outcome.reason ? ` (${outcome.reason})` : ''}`
        : outcome.status === 'inconclusive'
          ? `the red/green run was inconclusive: ${plain(clip(outcome.detail, 200))}`
          : `this PR's evidence was recorded without per-test results`;
    return [`⚪ **Tests** · not checked by devkit: ${why}`];
  }
  const tests = stored.tests.map((test) => ({ ...test, path: stored.files[test.file] ?? '' }));
  // Each stored entry is its own test: two may share a bounded name, never an entry.
  const matched = new Set<(typeof tests)[number]>();
  const unmatched: TestRef[] = [];
  for (const ref of claim.tests) {
    const hits = tests.filter((test) =>
      names(ref, { file: test.path, name: test.name, title: test.title }),
    );
    if (!hits.length) unmatched.push(ref);
    for (const hit of hits) matched.add(hit);
  }
  const all = [...matched.values()];
  const notLoaded = (test: (typeof tests)[number]) =>
    test.red === null &&
    stored.redNotLoaded.some((file) => file === test.path || file.endsWith(`/${test.path}`));
  const flipped = all.filter((test) => test.red === 'failed' && test.green === 'passed');
  const fresh = all.filter((test) => notLoaded(test) && test.green === 'passed');
  const failing = all.filter((test) => test.green === 'failed');
  const both = all.filter((test) => test.red === 'passed' && test.green === 'passed');
  const count = (n: number, one: string, many: string) =>
    n === 1 ? `1 test ${one}` : `${n} tests ${many}`;
  const at =
    data.head && stored.head !== data.head
      ? ` · run at ${short(stored.head)}, before the latest push`
      : '';
  const headline = failing.length
    ? `❌ **Tests** · ${count(failing.length, 'fails', 'fail')} on the head`
    : flipped.length || fresh.length
      ? `✅ **Tested** · ${[
          flipped.length
            ? `${count(flipped.length, 'fails on the base and passes', 'fail on the base and pass')} on the head`
            : '',
          fresh.length
            ? `${count(fresh.length, 'is new and passes on the head (its file', 'are new and pass on the head (their file')} did not load on the base)`
            : '',
        ]
          .filter(Boolean)
          .join('; ')}`
      : both.length
        ? `☑️ **Tests** · ${count(both.length, 'passes, but passed on the base too, so it does', 'pass, but passed on the base too, so they do')} not show this change`
        : all.length
          ? `⚪ **Tests** · ${count(all.length, 'ran', 'ran')} without going from red to green (skipped, or absent on the base)`
          : `⚠️ **Tests** · no test in the recorded run matches this claim's Tests: line`;
  if (compact) return [`${headline}${at}`];
  const detail = [
    ...failing.map((test) => `- ${span(test.name)} fails on the head: ${span(test.message ?? '')}`),
    ...flipped.map(
      (test) => `- ${span(test.name)} · on the base: ${span(test.message ?? 'failed')}`,
    ),
    ...fresh.map((test) => `- ${span(test.name)} · new`),
  ];
  const more = detail.length - SHOWN_TESTS;
  return [
    `${headline}${at}`,
    ...detail.slice(0, SHOWN_TESTS),
    ...(more > 0 ? [`- … and ${more} more`] : []),
    ...unmatched.map(
      (ref) =>
        `- no recorded test matches ${span(ref.file)}${ref.name ? ` › ${span(ref.name)}` : ''}${stored.omitted ? ` (${stored.omitted} tests were not stored)` : ''}`,
    ),
  ];
}

/** The QA lines of a claim's region: the stills whose flow step was tagged with this claim. */
function shownLines(claim: Claim, data: ClaimData, compact: boolean): string[] {
  const tagged = data.stills.filter((still) => still.claims.includes(claim.id));
  const stills = tagged.flatMap((still) => (still.url ? [{ ...still, url: still.url }] : []));
  if (!stills.length && tagged.length)
    return [`⏳ **Shown** · the QA still tagged ${claim.id} is still being uploaded`];
  if (!stills.length)
    return has(claim, 'Shown')
      ? [
          `⚠️ **Shown** · no uploaded QA still is tagged ${claim.id}: pass \`claim: '${claim.id}'\` to the \`step()\` that shows it and re-run the flow, or see the QA capture's notes for a still left out`,
        ]
      : [];
  const name = (still: TaggedStill) => `${still.flow} step ${still.step}`;
  const listed = stills.map((still) => `[${name(still)}](${still.url})`).join(', ');
  if (compact) return [`📸 **Shown** · ${listed}`];
  return [
    `📸 **Shown** · ${stills.map((still) => `${name(still)}: ${inlineText(clip(still.title, 120))}`).join(' · ')}`,
    ...stills
      .slice(0, SHOWN_STILLS)
      .flatMap((still) => ['', `<img src="${still.url}" width="360" alt="${name(still)}">`]),
  ];
}

const SHOWN_RENDERS = 3;
const SHOWN_TEXTS = 2;

/** A render or text a run at an earlier head wrote, still shown after a push made outside ship. */
const fromEarlier = (data: ClaimData, head: string | undefined): string =>
  data.head && head && head !== data.head ? ` · from ${short(head)}, before the latest push` : '';

/** A claim render's own name: its file name less the claim prefix and the extension. */
const fileLabel = (name: string): string => name.replace(/^C\d+-/, '').replace(/\.[a-z]+$/, '');

/** The before/after lines of a claim's region: each render its tests wrote, base beside head. */
function renderLines(claim: Claim, data: ClaimData, compact: boolean): string[] {
  const pairs = data.renders.filter((pair) => pair.claim === claim.id);
  if (!pairs.length) return [];
  // Every side says what it is, compact or not: an image, none, left out (and why), or uploading.
  const status = (side: ShownRender['before'], run: string) =>
    !side
      ? `no render from the ${run} run`
      : side.left
        ? `not in the PR: ${side.left}`
        : 'still uploading';
  if (compact) {
    const said = (side: ShownRender['before'], url: string | null, label: string, run: string) =>
      url ? `[${label}](${url})` : `${label}: ${status(side, run)}`;
    const links = (pair: ShownRender) =>
      `${said(pair.before, pair.beforeUrl, 'before', 'base')}, ${said(pair.after, pair.afterUrl, 'after', 'head')}`;
    return [
      `🖼️ **Before / after** · ${pairs.map((pair) => `${fileLabel(pair.name)}${fromEarlier(data, pair.head)}: ${links(pair)}`).join(' · ')}`,
    ];
  }
  const cell = (side: ShownRender['before'], url: string | null, alt: string, run: string) =>
    url ? `<img src="${url}" width="320" alt="${alt}">` : status(side, run);
  const more = pairs.length - SHOWN_RENDERS;
  return [
    ...pairs
      .slice(0, SHOWN_RENDERS)
      .flatMap((pair, at) => [
        ...(at ? [''] : []),
        `🖼️ **Before / after** · \`${fileLabel(pair.name)}\`${pair.before?.sha === pair.after?.sha ? ' · the same on the base and the head' : ''}${fromEarlier(data, pair.head)}`,
        '',
        '| Before (base) | After (head) |',
        '| --- | --- |',
        `| ${cell(pair.before, pair.beforeUrl, `${pair.name} before`, 'base')} | ${cell(pair.after, pair.afterUrl, `${pair.name} after`, 'head')} |`,
      ]),
    ...(more > 0 ? ['', `… and ${more} more in the Renders section`] : []),
  ];
}

/** The text lines of a claim's region: each text render as a diff of its base and head versions. */
function textLines(claim: Claim, data: ClaimData, compact: boolean): string[] {
  const texts = data.texts.filter((text) => text.claim === claim.id);
  const heading = (text: TextRender) =>
    `📄 **Before / after** · \`${fileLabel(text.name)}\` · ${textState(text)}${fromEarlier(data, text.head)}`;
  if (compact) return texts.length ? [texts.map(heading).join(' · ')] : [];
  const more = texts.length - SHOWN_TEXTS;
  const shown = texts.slice(0, SHOWN_TEXTS).flatMap((text, at) => {
    if (!text.diff.length) return [...(at ? [''] : []), heading(text)];
    // The fence outruns any backtick run in the text, so no line of it can close the block.
    const run = Math.max(
      2,
      ...text.diff.map((line) => Math.max(0, ...(line.match(/`+/g) ?? []).map((m) => m.length))),
    );
    const fence = '`'.repeat(run + 1);
    return [...(at ? [''] : []), heading(text), '', `${fence}diff`, ...text.diff, fence];
  });
  return [
    ...shown,
    ...(more > 0
      ? ['', `… and ${more} more text${more === 1 ? '' : 's'}, named in the Renders section`]
      : []),
  ];
}

function region(claim: Claim, data: ClaimData, compact: boolean): string | null {
  // Each group is its own paragraph: a line right after a list item would join that item.
  const groups = [
    has(claim, 'Tests') ? testLines(claim, data, compact) : [],
    renderLines(claim, data, compact),
    textLines(claim, data, compact),
    shownLines(claim, data, compact),
  ].filter((group) => group.length);
  if (!groups.length) return null;
  const lines = groups.flatMap((group, at) => (at ? ['', ...group] : group));
  return [
    claimRegionBegin(claim.id),
    `> <sub>devkit ship · evidence for ${claim.id}</sub>`,
    '>',
    ...lines.map((line) => (line ? `> ${line}` : '>')),
    claimRegionEnd(claim.id),
  ].join('\n');
}

/** `body` with a fresh evidence region under each claim, built from what the body's evidence block
 * holds; `head` is the PR's current head, when known. Idempotent, and a no-op without claims. */
export function refreshClaims(body: string, head: string | null, compact = false): string {
  const text = withoutClaimRegions(body);
  const claims = parseClaims(text);
  if (!claims.length) return text;
  const data = claimData(text, head);
  return claims.reduceRight((out, claim) => {
    const lines = region(claim, data, compact);
    return lines ? `${out.slice(0, claim.end)}\n\n${lines}${out.slice(claim.end)}` : out;
  }, text);
}
