// Each claim's evidence region, and the claims-at-a-glance table above the first claim. A region
// leads with one verdict line per kind of evidence and keeps the detail behind it collapsed.
import { codeSpan } from '../../../baseline-status/regression/markdown.mts';
import {
  blockSpan,
  claimRegionBegin,
  claimRegionEnd,
  clip,
  readEvidenceBlock,
  SUMMARY_BEGIN,
  SUMMARY_END,
  withoutClaimRegions,
} from '../block.mts';
import {
  type Claim,
  hasLine,
  namesTest,
  parseClaims,
  storedTests,
  type StoredTests,
  type TestRef,
} from '../claims.mts';
import {
  inlineText,
  type ShownRender,
  shownRenders,
  shownTexts,
  type TaggedStill,
  taggedStills,
  type TextRender,
  textState,
} from '../media.mts';

interface ClaimData {
  head: string | null;
  stored: StoredTests | null;
  outcome: ReturnType<typeof readEvidenceBlock>;
  stills: TaggedStill[];
  renders: ShownRender[];
  texts: TextRender[];
}

function claimData(body: string, head: string | null): ClaimData {
  const span = blockSpan(body);
  return {
    head,
    stored: storedTests(span ? body.slice(span.start, span.end) : null),
    outcome: readEvidenceBlock(body, head ?? ''),
    stills: taggedStills(body),
    renders: shownRenders(body),
    texts: shownTexts(body),
  };
}

/** One kind of evidence under a claim: the verdict a reviewer reads first, the few words the
 * claims table shows, anything that must stay in view, and the detail kept collapsed. */
interface Verdict {
  glyph: string;
  label: string;
  summary: string;
  brief: string;
  visible?: string[];
  detail?: { title: string; lines: string[] };
}

const SHOWN_TESTS = 4;
const SHOWN_STILLS = 2;
const SHOWN_RENDERS = 3;
const SHOWN_TEXTS = 2;
const span = (text: string): string => codeSpan(clip(text.replace(/\s+/g, ' ').trim(), 160));
const short = (sha: string): string => `\`${sha.slice(0, 12)}\``;
const tests = (n: number, one: string, many: string): string =>
  n === 1 ? `1 test ${one}` : `${n} tests ${many}`;
/** A claim render's own name: its file name less the claim prefix and the extension. */
const fileLabel = (name: string): string => name.replace(/^C\d+-/, '').replace(/\.[a-z]+$/, '');

/** A render or text a run at an earlier head wrote, still shown after a push made outside ship. */
const fromEarlier = (data: ClaimData, head: string | undefined): string =>
  data.head && head && head !== data.head ? ` · from ${short(head)}, before the latest push` : '';

/** Why devkit has no per-test result to show; the run's own detail is said once, in the block. */
function uncheckedWhy(outcome: ClaimData['outcome']): string {
  if (!outcome) return 'ship has not recorded a red/green run for this PR';
  if (outcome.status === 'not-run')
    return `red/green not run${outcome.reason ? ` (${outcome.reason})` : ''}`;
  if (outcome.status === 'inconclusive')
    return 'the red/green run was inconclusive (see Automated evidence)';
  return "this PR's evidence predates per-test results";
}

/** How the tests a claim names ran on red and on green. */
function testVerdict(claim: Claim, data: ClaimData): Verdict {
  const { stored } = data;
  if (!stored) {
    const why = uncheckedWhy(data.outcome);
    return { glyph: '⚪', label: 'Not checked by devkit', summary: why, brief: 'not checked' };
  }
  const all = stored.tests.map((test) => ({ ...test, path: stored.files[test.file] ?? '' }));
  // Each stored entry is its own test: two may share a bounded name, never an entry.
  const matched = new Set<(typeof all)[number]>();
  const unmatched: TestRef[] = [];
  for (const ref of claim.tests) {
    const hits = all.filter((test) =>
      namesTest(ref, { file: test.path, name: test.name, title: test.title }),
    );
    if (!hits.length) unmatched.push(ref);
    for (const hit of hits) matched.add(hit);
  }
  const ran = [...matched];
  const notLoaded = (test: (typeof all)[number]) =>
    test.red === null &&
    stored.redNotLoaded.some((file) => file === test.path || file.endsWith(`/${test.path}`));
  const flipped = ran.filter((test) => test.red === 'failed' && test.green === 'passed');
  const fresh = ran.filter((test) => notLoaded(test) && test.green === 'passed');
  const failing = ran.filter((test) => test.green === 'failed');
  const title = (test: (typeof all)[number]) => span(test.title ?? test.name);
  const listed = [
    ...failing.map((test) => `- ${title(test)} fails on the head: ${span(test.message ?? '')}`),
    ...flipped.map((test) => `- ${title(test)} · on the base: ${span(test.message ?? 'failed')}`),
    ...fresh.map((test) => `- ${title(test)} · new`),
  ];
  const more = listed.length - SHOWN_TESTS;
  const omitted = stored.omitted ? ` (${stored.omitted} tests were not stored)` : '';
  const lines = [
    ...listed.slice(0, SHOWN_TESTS),
    ...(more > 0 ? [`- … and ${more} more`] : []),
    ...unmatched.map(
      (ref) =>
        `- no recorded test matches ${span(ref.file)}${ref.name ? ` › ${span(ref.name)}` : ''}${omitted}`,
    ),
  ];
  const missed = unmatched.length
    ? ` · ${unmatched.length} named test${unmatched.length === 1 ? '' : 's'} did not run`
    : '';
  const stale =
    data.head && stored.head !== data.head
      ? ` · run at ${short(stored.head)}, before the latest push`
      : '';
  // A pass that some named test or a later push leaves in doubt says so at a glance, in the table too.
  const doubt = `${missed ? ' · a named test did not run' : ''}${stale ? ' · before the latest push' : ''}`;
  const verdict = (glyph: string, label: string, summary: string, brief: string): Verdict => {
    const out: Verdict = {
      glyph: doubt && glyph === '✅' ? '⚠️' : glyph,
      label,
      summary: `${summary}${missed}${stale}`,
      brief: `${brief}${doubt}`,
    };
    if (lines.length) out.detail = { title: 'Which tests', lines };
    return out;
  };
  if (failing.length)
    return verdict('❌', 'Fails on the head', tests(failing.length, 'fails', 'fail'), 'fails');
  if (flipped.length || fresh.length) {
    const said = [
      flipped.length
        ? `${tests(flipped.length, 'fails on the base and passes', 'fail on the base and pass')} on the head`
        : '',
      fresh.length
        ? `${tests(fresh.length, 'is new and passes on the head (its file', 'are new and pass on the head (their file')} did not load on the base)`
        : '',
    ].filter(Boolean);
    return verdict('✅', 'Tested', said.join('; '), 'tested');
  }
  const both = ran.filter((test) => test.red === 'passed' && test.green === 'passed');
  if (both.length) {
    const rest = ran.length - both.length;
    const others = rest
      ? `; ${tests(rest, 'was skipped or absent on one run', 'were skipped or absent on one run')}`
      : '';
    return verdict(
      '☑️',
      'Does not show the change',
      `${tests(both.length, 'passes on the base too', 'pass on the base too')}${others}`,
      'passes on the base too',
    );
  }
  if (ran.length)
    return verdict(
      '⚪',
      'Not red to green',
      `${tests(ran.length, 'was skipped or absent on one run', 'were skipped or absent on one run')}`,
      'not red to green',
    );
  return verdict(
    '⚠️',
    'No test matches',
    'the Tests: line names no recorded test',
    'no test matches',
  );
}

/** The before/after images the claim's tests wrote, one verdict each, the table kept in view. */
function renderVerdicts(claim: Claim, data: ClaimData, compact: boolean): Verdict[] {
  const pairs = data.renders.filter((pair) => pair.claim === claim.id);
  const more = pairs.length - SHOWN_RENDERS;
  // Every side says what it is, compact or not: an image, none, left out (and why), or uploading.
  const status = (side: ShownRender['before'], run: string) =>
    !side
      ? `no render from the ${run} run`
      : side.left
        ? `not in the PR: ${side.left}`
        : 'still uploading';
  const cell = (side: ShownRender['before'], url: string | null, alt: string, run: string) =>
    url ? `<img src="${url}" width="320" alt="${alt}">` : status(side, run);
  const said = (side: ShownRender['before'], url: string | null, label: string, run: string) =>
    url ? `[${label}](${url})` : `${label}: ${status(side, run)}`;
  return pairs.slice(0, SHOWN_RENDERS).map((pair, at) => {
    const same = pair.before?.sha === pair.after?.sha ? ' · the same on the base and the head' : '';
    const rest =
      more > 0 && at === SHOWN_RENDERS - 1 ? ` · ${more} more in the Renders section` : '';
    const links = `${said(pair.before, pair.beforeUrl, 'before', 'base')}, ${said(pair.after, pair.afterUrl, 'after', 'head')}`;
    const name = `\`${fileLabel(pair.name)}\``;
    return {
      glyph: '🖼️',
      label: 'Before / after',
      summary: `${name}${compact ? ` · ${links}` : ''}${same}${fromEarlier(data, pair.head)}${rest}`,
      brief: `before/after ${name}`,
      visible: [
        '',
        '| Before (base) | After (head) |',
        '| --- | --- |',
        `| ${cell(pair.before, pair.beforeUrl, `${pair.name} before`, 'base')} | ${cell(pair.after, pair.afterUrl, `${pair.name} after`, 'head')} |`,
      ],
    };
  });
}

/** The text the claim's tests wrote on the base and the head, its diff collapsed. */
function textVerdicts(claim: Claim, data: ClaimData): Verdict[] {
  const texts = data.texts.filter((text) => text.claim === claim.id);
  const more = texts.length - SHOWN_TEXTS;
  return texts.slice(0, SHOWN_TEXTS).map((text, at) => {
    const rest =
      more > 0 && at === SHOWN_TEXTS - 1 ? ` · ${more} more, named in the Renders section` : '';
    // The fence outruns any backtick run in the text, so no line of it can close the block.
    const run = Math.max(
      2,
      ...text.diff.map((line) => Math.max(0, ...(line.match(/`+/g) ?? []).map((m) => m.length))),
    );
    const fence = '`'.repeat(run + 1);
    const name = `\`${fileLabel(text.name)}\``;
    const out: Verdict = {
      glyph: '📄',
      label: 'Text before / after',
      summary: `${name} · ${textState(text)}${fromEarlier(data, text.head)}${rest}`,
      brief: `text ${name}`,
    };
    // Same, too different, or apart only in line endings: no diff lines, and the state says why.
    if (text.diff.length)
      out.detail = { title: 'Diff', lines: [`${fence}diff`, ...text.diff, fence] };
    return out;
  });
}

/** The QA stills whose flow step was tagged with this claim. */
function shownVerdict(claim: Claim, data: ClaimData): Verdict | null {
  const tagged = data.stills.filter((still) => still.claims.includes(claim.id));
  const stills = tagged.flatMap((still) => (still.url ? [{ ...still, url: still.url }] : []));
  const left = tagged.find((still) => still.left);
  const uploading = tagged.some((still) => !still.url && !still.left);
  if (!stills.length && !uploading && left?.left)
    return {
      glyph: '⚠️',
      label: 'Not shown',
      summary: `${left.flow} step ${left.step} is not in the PR: ${clip(left.left, 160)}`,
      brief: 'QA still left out',
    };
  if (!stills.length && tagged.length)
    return {
      glyph: '⏳',
      label: 'Shown',
      summary: 'its QA still is still being uploaded',
      brief: 'shown',
    };
  if (!stills.length)
    return hasLine(claim, 'Shown')
      ? {
          glyph: '⚠️',
          label: 'Not shown',
          summary: `no uploaded QA still is tagged ${claim.id}: pass \`claim: '${claim.id}'\` to the \`step()\` that shows it and re-run the flow, or see the QA capture's notes`,
          brief: 'no QA still',
        }
      : null;
  const name = (still: TaggedStill) => `${still.flow} step ${still.step}`;
  // How a still's recording is behind the PR's code, said beside its link; '' when it is current.
  const behind = (still: TaggedStill) =>
    `${still.older ? ` · ${still.older}` : ''}${fromEarlier(data, still.head)}`;
  const current = stills.some((still) => !behind(still));
  return {
    glyph: current ? '📸' : '⚠️',
    label: current ? 'Shown' : 'Shown on earlier code',
    summary: stills.map((still) => `[${name(still)}](${still.url})${behind(still)}`).join(', '),
    brief: `shown ${current ? '' : 'on earlier code '}in ${stills.map(name).join(', ')}`,
    detail: {
      title: 'Stills',
      lines: stills
        .slice(0, SHOWN_STILLS)
        .flatMap((still, at) => [
          ...(at ? [''] : []),
          `${name(still)} · ${inlineText(clip(still.title, 120))}`,
          '',
          `<img src="${still.url}" width="360" alt="${name(still)}">`,
        ]),
    },
  };
}

function claimVerdicts(claim: Claim, data: ClaimData, compact: boolean): Verdict[] {
  const shown = shownVerdict(claim, data);
  return [
    ...(hasLine(claim, 'Tests') ? [testVerdict(claim, data)] : []),
    ...renderVerdicts(claim, data, compact),
    ...textVerdicts(claim, data),
    ...(shown ? [shown] : []),
  ];
}

/** A verdict's line first, then what stays in view, then its collapsed detail. */
function verdictLines(verdict: Verdict, compact: boolean): string[] {
  const line = `${verdict.glyph} **${verdict.label}** · ${verdict.summary}`;
  if (compact) return [line];
  const { detail } = verdict;
  return [
    line,
    ...(verdict.visible ?? []),
    ...(detail
      ? ['', `<details><summary>${detail.title}</summary>`, '', ...detail.lines, '', '</details>']
      : []),
  ];
}

function region(claim: Claim, verdicts: Verdict[], compact: boolean): string | null {
  if (!verdicts.length) return null;
  // Each verdict is its own paragraph: a line right after a list item would join that item.
  const lines = verdicts.flatMap((verdict, at) => [
    ...(at ? [''] : []),
    ...verdictLines(verdict, compact),
  ]);
  return [
    claimRegionBegin(claim.id),
    ...lines.map((line) => (line ? `> ${line}` : '>')),
    claimRegionEnd(claim.id),
  ].join('\n');
}

/** A table cell of caller or devkit text: no column break, no tag. */
const cell = (text: string): string =>
  text.replace(/\s+/g, ' ').replaceAll('|', '\\|').replaceAll('<', '&lt;');

/** One row per claim: its first verdict's glyph, the claim, and what devkit found for it. */
function summary(claims: readonly Claim[], verdicts: readonly Verdict[][]): string {
  const rows = claims.map((claim, at) => {
    const found = verdicts[at];
    const unchecked = claim.lines.find((line) => line.label === 'Not checked')?.text;
    const said = found.length
      ? found.map((verdict) => verdict.brief).join(' · ')
      : unchecked
        ? `not checked: ${clip(unchecked, 80)}`
        : 'no evidence named';
    return `| ${found[0]?.glyph ?? '➖'} | **${claim.id}** · ${cell(clip(claim.title, 120))} | ${cell(said)} |`;
  });
  return [
    SUMMARY_BEGIN,
    '| | Claim | Evidence |',
    '| --- | --- | --- |',
    ...rows,
    SUMMARY_END,
  ].join('\n');
}

/** `body` with each claim's region and the claims table rebuilt from its evidence block; idempotent,
 * a no-op without claims. `head` is the PR's current head, when known. */
export function refreshClaims(body: string, head: string | null, compact = false): string {
  const text = withoutClaimRegions(body);
  const claims = parseClaims(text);
  if (!claims.length) return text;
  const data = claimData(text, head);
  const verdicts = claims.map((claim) => claimVerdicts(claim, data, compact));
  const withRegions = claims.reduceRight((out, claim, at) => {
    const lines = region(claim, verdicts[at], compact);
    return lines ? `${out.slice(0, claim.end)}\n\n${lines}${out.slice(claim.end)}` : out;
  }, text);
  // Every region sits after the first claim's heading, so its offset still holds here.
  const first = claims[0].start;
  return `${withRegions.slice(0, first)}${summary(claims, verdicts)}\n\n${withRegions.slice(first)}`;
}
