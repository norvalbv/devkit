import { describe, expect, it } from 'vitest';
import {
  REGRESSION_EVIDENCE_SCHEMA,
  type RegressionEvidence,
  type RegressionOperandEvidence,
  type RegressionTestResult,
} from '../../baseline-status/regression/evidence.mts';
import { callerText, renderEvidenceBlock, withSection } from './block.mts';
import type { EvidenceEntry } from '../../machine/manifest.mts';
import {
  type MediaPlan,
  renderQaSection,
  renderRendersSection,
  textRender,
  withRendersSection,
} from './media.mts';
import { refreshClaims } from './claim-regions/regions.mts';
import { claimProblems, parseClaims, testsDataLine } from './claims.mts';
import { BODY_LIMIT, finalBody } from './pr-body.mts';

const HEAD = 'a'.repeat(40);
const URL_A = 'https://github.com/user-attachments/assets/aaaa-1111';

const BODY = `## Why
The wizard is being rebuilt.

## Changes
### C1 · The top bar can show the shop logo as a rounded tile
Code: \`Toolbar\` · \`shape="tile"\`
Tests: \`src/toolbar.test.tsx\` › "renders the tile"
Shown: QA step 2

### C2 · The close button is easier to tap
Code: \`Toolbar\` · \`largeClose\`
Tests: \`src/toolbar.test.tsx\` › "grows the close target", \`src/new.test.tsx\`

### C3 · The saving message moved into its own component
Not checked: no visible change

## Decisions to challenge
- 44px rather than 24px, because phones.
`;

function operand(
  results: RegressionTestResult[],
  notLoaded: string[] = [],
): RegressionOperandEvidence {
  return {
    requestedRef: 'x',
    sha: 'x',
    exitCode: 1,
    signal: null,
    spawnError: false,
    stdoutFile: '',
    stderrFile: '',
    commandResultFile: '',
    stdoutSha256: '',
    stderrSha256: '',
    commandResultSha256: '',
    reportFile: null,
    reportSha256: null,
    reportError: null,
    testCounts: null,
    failures: [],
    fileErrors: notLoaded.map((file) => ({
      fullName: `<checkout>/${file}`,
      message: 'Cannot find module',
    })),
    results,
    resultsOmitted: 0,
  };
}

function test(
  file: string,
  name: string,
  status: RegressionTestResult['status'],
  message?: string,
  fullName = name,
): RegressionTestResult {
  const result: RegressionTestResult = { file, fullName, name, status };
  if (message) result.message = message;
  return result;
}

const EVIDENCE: RegressionEvidence = {
  schema: REGRESSION_EVIDENCE_SCHEMA,
  status: 'captured',
  createdAt: '',
  reason: '',
  command: { argv: [], callerPrefix: '', vitestReport: null },
  dependency: { source: null, mutableStoreException: false },
  cleanup: { redCloneRemoved: true, greenCloneRemoved: true },
  callerBoundarySamples: { beforeSha256: '', afterSha256: '', matched: true },
  red: operand(
    [
      test('src/toolbar.test.tsx', 'renders the tile', 'failed', 'expected "circle" to be "tile"'),
      test('src/toolbar.test.tsx', 'grows the close target', 'failed', 'expected 32 to be 44'),
      test('src/toolbar.test.tsx', 'keeps the title', 'passed'),
    ],
    ['src/new.test.tsx'],
  ),
  green: operand([
    test('src/toolbar.test.tsx', 'renders the tile', 'passed'),
    test('src/toolbar.test.tsx', 'grows the close target', 'passed'),
    test('src/toolbar.test.tsx', 'keeps the title', 'passed'),
    test('src/new.test.tsx', 'saves', 'passed'),
  ]),
};

const OUTCOME = {
  status: 'captured',
  reason: null,
  detail: 'ok',
  headSha: HEAD,
  baseSha: null,
} as const;

/** A PR body as ship leaves it: the caller's text, then the evidence block with the tests line. */
function shipped(body = BODY, evidence: RegressionEvidence | null = EVIDENCE): string {
  const tests = testsDataLine(evidence, HEAD, parseClaims(body));
  const outcome = {
    status: 'captured',
    reason: null,
    detail: 'ok',
    headSha: HEAD,
    baseSha: null,
  } as const;
  return `${body}\n${renderEvidenceBlock(outcome, null, undefined, tests)}\n`;
}

describe('parseClaims', () => {
  it('reads each claim, its lines and the tests it names, stopping at the next heading', () => {
    const claims = parseClaims(BODY);
    expect(claims.map((claim) => [claim.id, claim.title])).toEqual([
      ['C1', 'The top bar can show the shop logo as a rounded tile'],
      ['C2', 'The close button is easier to tap'],
      ['C3', 'The saving message moved into its own component'],
    ]);
    expect(claims[1].tests).toEqual([
      { file: 'src/toolbar.test.tsx', name: 'grows the close target' },
      { file: 'src/new.test.tsx', name: null },
    ]);
    expect(BODY.slice(0, claims[2].end).endsWith('Not checked: no visible change')).toBe(true);
  });

  it('ignores claim-like headings inside the evidence block', () => {
    const body = `${BODY}\n<!-- devkit:evidence:begin -->\n### C9 · pasted\nTests: \`x\`\n<!-- devkit:evidence:end -->\n`;
    expect(parseClaims(body).map((claim) => claim.id)).toEqual(['C1', 'C2', 'C3']);
  });
});

describe('claimProblems', () => {
  it('accepts the template and a body with no claims unless they are required', () => {
    expect(claimProblems(BODY, true)).toEqual([]);
    expect(claimProblems('Fixes the toolbar.', false)).toEqual([]);
    expect(claimProblems('Fixes the toolbar.', true)[0]).toMatch(/^the PR body has no claims/);
  });

  it('names each claim that needs fixing and why', () => {
    const body = [
      '### C1 · `Toolbar` gains `shape`',
      'Tests: the toolbar tests',
      '',
      '### C1 · Duplicate',
      'Why: none',
      '',
      '### C2 ·',
      'Not checked: nothing',
    ].join('\n');
    expect(claimProblems(body, false)).toEqual([
      "C1's heading names code: keep it to what changed for a user or caller, and put code names on its Code: line",
      'C1\'s Tests: line names no test: write `path/to/file.test.ts` › "test name"',
      'C1 is used by two claims: number each claim once',
      'C1 has no Tests:, Shown: or Not checked: line: say how it is shown, or what you did not check',
      "C2's heading says nothing after its id",
    ]);
  });
});

describe('refreshClaims', () => {
  it("puts each claim's own test evidence right under it, red message included", () => {
    const body = refreshClaims(shipped(), HEAD);
    const c1 = body.slice(body.indexOf('### C1'), body.indexOf('### C2'));
    expect(c1).toContain('<!-- devkit:evidence:claim:C1:begin -->');
    expect(c1).toContain('> ✅ **Tested** · 1 test fails on the base and passes on the head');
    expect(c1).toContain('> - `renders the tile` · on the base: `expected "circle" to be "tile"`');
    expect(c1).not.toContain('grows the close target');
    const c2 = body.slice(body.indexOf('### C2'), body.indexOf('### C3'));
    expect(c2).toContain(
      '✅ **Tested** · 1 test fails on the base and passes on the head; 1 test is new and passes on the head (its file did not load on the base)',
    );
    expect(body.slice(body.indexOf('### C3'))).not.toContain('claim:C3:begin');
  });

  it('is idempotent and leaves every byte the caller wrote in place', () => {
    const once = refreshClaims(shipped(), HEAD);
    expect(refreshClaims(once, HEAD)).toBe(once);
    expect(callerText(once)).toBe(callerText(shipped()));
  });

  it('says plainly when no red/green run was recorded, or a named test did not run', () => {
    const none = refreshClaims(BODY, HEAD);
    expect(none).toContain(
      '> ⚪ **Not checked by devkit** · ship has not recorded a red/green run for this PR',
    );
    const renamed = BODY.replace('"renders the tile"', '"renders a tile"');
    const missing = refreshClaims(shipped(renamed), HEAD);
    expect(missing).toContain(
      '> ⚠️ **No test matches** · the Tests: line names no recorded test · 1 named test did not run',
    );
    expect(missing).toContain(
      '- no recorded test matches `src/toolbar.test.tsx` › `renders a tile`',
    );
  });

  it('puts a claims table above the first claim, one row each, and strips it like a region', () => {
    const body = refreshClaims(shipped(), HEAD);
    const table = [
      '<!-- devkit:evidence:summary:begin -->',
      '| | Claim | Evidence |',
      '| --- | --- | --- |',
      '| ✅ | **C1** · The top bar can show the shop logo as a rounded tile | tested · no QA still |',
      '| ✅ | **C2** · The close button is easier to tap | tested |',
      '| ➖ | **C3** · The saving message moved into its own component | not checked: no visible change |',
      '<!-- devkit:evidence:summary:end -->',
      '',
      '### C1 ·',
    ].join('\n');
    expect(body).toContain(`## Changes\n${table}`);
    expect(refreshClaims(body, HEAD)).toBe(body);
    expect(callerText(body).trimEnd()).toBe(callerText(shipped()).trimEnd());
  });

  it('leads each region with a verdict line and keeps the tests behind it collapsed', () => {
    const body = refreshClaims(shipped(), HEAD);
    const c1 = body.slice(
      body.indexOf('<!-- devkit:evidence:claim:C1:begin'),
      body.indexOf('### C2'),
    );
    expect(c1).toMatch(
      /:begin -->\n> ✅ \*\*Tested\*\* · 1 test fails on the base and passes on the head\n>\n> <details><summary>Which tests<\/summary>\n/,
    );
    expect(c1).not.toContain('evidence for C1');
  });

  it('reads a body saved with CRLF line endings, and stays idempotent on it', () => {
    const crlf = refreshClaims(shipped(), HEAD).replaceAll('\n', '\r\n');
    const again = refreshClaims(crlf, HEAD);
    expect(again.match(/claim:C1:begin/g)).toHaveLength(1);
    expect(refreshClaims(again, HEAD)).toBe(again);
    expect(callerText(crlf)).not.toContain('claim:C1');
  });

  it('reads the template: Code and Tests folded in a details block, the region after it', () => {
    const body = [
      '### C1 · The bar shows a tile',
      'Why: the logo step needs it',
      '',
      '<details><summary>Code and tests</summary>',
      '',
      '- Code: `Toolbar` · `shape`',
      '- Tests: `src/toolbar.test.tsx` › "renders the tile"',
      '',
      '</details>',
      '',
    ].join('\n');
    expect(parseClaims(body)[0].tests).toEqual([
      { file: 'src/toolbar.test.tsx', name: 'renders the tile' },
    ]);
    expect(claimProblems(body, true)).toEqual([]);
    expect(refreshClaims(body, HEAD)).toContain(
      '</details>\n\n<!-- devkit:evidence:claim:C1:begin -->\n> ⚪ **Not checked by devkit**',
    );
  });

  it('reads tests listed as items under a bare Tests: line', () => {
    const body =
      '### C1 · The bar shows a tile\nTests:\n- `src/toolbar.test.tsx` › "renders the tile"\n';
    expect(parseClaims(body)[0].tests).toEqual([
      { file: 'src/toolbar.test.tsx', name: 'renders the tile' },
    ]);
    expect(claimProblems(body, false)).toEqual([]);
  });

  it('says a red/green run that was inconclusive was one, rather than blaming the record', () => {
    const outcome = {
      status: 'inconclusive',
      reason: null,
      detail: 'the tests did not finish within 300s\n<b>stderr</b>',
      headSha: HEAD,
      baseSha: null,
    } as const;
    const body = refreshClaims(`${BODY}\n${renderEvidenceBlock(outcome, null)}\n`, HEAD);
    // The run's own detail is said once, in the block, never repeated under each claim.
    const c1 = body.slice(body.indexOf('### C1'), body.indexOf('### C2'));
    expect(c1).toContain(
      '> ⚪ **Not checked by devkit** · the red/green run was inconclusive (see Automated evidence)',
    );
    expect(c1).not.toContain('300s');
  });

  it("shows a test failing on the head with the head's own failure, not the base's", () => {
    const failing: RegressionEvidence = {
      ...EVIDENCE,
      red: operand([
        test('src/toolbar.test.tsx', 'renders the tile', 'failed', 'base: no such file'),
      ]),
      green: operand([
        test('src/toolbar.test.tsx', 'renders the tile', 'failed', 'head: wrong colour'),
      ]),
    };
    const body = refreshClaims(shipped(BODY, failing), HEAD);
    expect(body).toContain('- `renders the tile` fails on the head: `head: wrong colour`');
  });

  it('marks a run recorded at an earlier head', () => {
    const body = refreshClaims(shipped(), 'b'.repeat(40));
    expect(body).toContain(`run at \`${'a'.repeat(12)}\`, before the latest push`);
    // At a glance too: the table never shows a clean pass for results a later push may have changed.
    expect(body).toContain(
      '| ⚠️ | **C1** · The top bar can show the shop logo as a rounded tile | tested · before the latest push · no QA still |',
    );
  });

  it('says in the table when a test a claim names did not run', () => {
    const body = refreshClaims(
      shipped(BODY.replace('› "renders the tile"', '› "renders the tile", `src/gone.test.tsx`')),
      HEAD,
    );
    expect(body).toMatch(/\| ⚠️ \| \*\*C1\*\* · [^|]+ \| tested · a named test did not run/);
  });

  it('counts only the tests that pass on both runs as passing on the base too', () => {
    const skipped: RegressionEvidence = {
      ...EVIDENCE,
      red: operand([
        test('src/toolbar.test.tsx', 'grows the close target', 'passed'),
        test('src/new.test.tsx', 'saves', 'skipped'),
      ]),
      green: operand([
        test('src/toolbar.test.tsx', 'grows the close target', 'passed'),
        test('src/new.test.tsx', 'saves', 'passed'),
      ]),
    };
    const said =
      '☑️ **Does not show the change** · 1 test passes on the base too; 1 test was skipped or absent on one run';
    expect(refreshClaims(shipped(BODY, skipped), HEAD)).toContain(said);
    // Skipped on the head instead: the wording names no side it cannot know.
    const headSkip: RegressionEvidence = {
      ...skipped,
      red: operand([
        test('src/toolbar.test.tsx', 'grows the close target', 'passed'),
        test('src/new.test.tsx', 'saves', 'passed'),
      ]),
      green: operand([
        test('src/toolbar.test.tsx', 'grows the close target', 'passed'),
        test('src/new.test.tsx', 'saves', 'skipped'),
      ]),
    };
    expect(refreshClaims(shipped(BODY, headSkip), HEAD)).toContain(said);
  });

  it('shows the QA stills a flow step tagged with the claim, and asks for a tag it lacks', () => {
    const sha = '0123456789ab';
    const qa = [
      '<!-- devkit:evidence:qa:begin -->',
      `**Step 2 · Choose the tile** · shows \`C1\` · sha \`${sha}\` · 10 KB`,
      '',
      `![logo step 2](${URL_A})`,
      `<!-- devkit:evidence:qa:data [{"sha":"${sha}","flow":"logo","step":2,"title":"Choose the tile","claims":["C1"]}] -->`,
      '<!-- devkit:evidence:qa:end -->',
    ].join('\n');
    const body = refreshClaims(withSection('qa', shipped(), qa), HEAD);
    const c1 = body.slice(body.indexOf('### C1'), body.indexOf('### C2'));
    expect(c1).toContain(`> 📸 **Shown** · [logo step 2](${URL_A})`);
    expect(c1).toContain(
      `> <details><summary>Stills</summary>\n>\n> logo step 2 · Choose the tile\n>\n> <img src="${URL_A}" width="360" alt="logo step 2">`,
    );
    const untagged = refreshClaims(shipped(), HEAD);
    expect(untagged).toContain(
      "> ⚠️ **Not shown** · no uploaded QA still is tagged C1: pass `claim: 'C1'`",
    );
    const pending = refreshClaims(
      withSection('qa', shipped(), qa.replace(URL_A, `./${sha}.png`)),
      HEAD,
    );
    expect(pending).toContain('> ⏳ **Shown** · its QA still is still being uploaded');
  });

  it("shows a claim's renders base beside head, and says which side is still uploading or absent", () => {
    const pairs = [
      {
        name: 'C1-tile.png',
        claim: 'C1',
        before: { sha: 'aaaaaaaaaaaa', bytes: 10 },
        after: { sha: 'bbbbbbbbbbbb', bytes: 10 },
      },
      { name: 'C1-new.png', claim: 'C1', before: null, after: { sha: 'cccccccccccc', bytes: 10 } },
    ];
    const refs = new Map([
      ['aaaaaaaaaaaa', URL_A],
      ['bbbbbbbbbbbb', './bbbbbbbbbbbb.png'],
      ['cccccccccccc', `${URL_A}c`],
    ]);
    const body = refreshClaims(
      withRendersSection(shipped(), renderRendersSection(pairs, refs, [])),
      HEAD,
    );
    const c1 = body.slice(body.indexOf('### C1'), body.indexOf('### C2'));
    expect(c1).toContain(
      `> | <img src="${URL_A}" width="320" alt="C1-tile.png before"> | still uploading |`,
    );
    expect(c1).toContain(
      `> | no render from the base run | <img src="${URL_A}c" width="320" alt="C1-new.png after"> |`,
    );
  });

  it("marks a render from before a push, and keeps every side's status when compact", () => {
    const pairs = [
      {
        name: 'C1-tile.png',
        claim: 'C1',
        before: null,
        after: { sha: 'bbbbbbbbbbbb', bytes: 10, left: 'over the 10 MB limit' },
      },
    ];
    const old = 'c'.repeat(40);
    const body = withRendersSection(shipped(), renderRendersSection(pairs, new Map(), [], [], old));
    expect(refreshClaims(body, HEAD)).toContain(
      `> 🖼️ **Before / after** · \`tile\` · from \`${'c'.repeat(12)}\`, before the latest push`,
    );
    expect(refreshClaims(body, old)).toContain('> 🖼️ **Before / after** · `tile`\n');
    expect(refreshClaims(body, old, true)).toContain(
      '> 🖼️ **Before / after** · `tile` · before: no render from the base run, after: not in the PR: over the 10 MB limit',
    );
  });

  it('says why a text shows no diff, never as a count of 0, and counts one text left out as one', () => {
    const many = (prefix: string) =>
      Array.from({ length: 3000 }, (_, i) => `${prefix}${i}`).join('\n');
    const texts = [
      textRender('C1-a.txt', 'C1', many('a'), many('b')),
      textRender('C1-b.txt', 'C1', 'x\r\n', 'x\n'),
      textRender('C1-c.txt', 'C1', 'x\n', 'y\n'),
    ];
    const section = renderRendersSection([], new Map(), [], texts);
    const body = refreshClaims(withRendersSection(shipped(), section), HEAD);
    // Neither has diff lines, so neither gets an empty Diff fold.
    expect(body).toContain(
      [
        '> 📄 **Text before / after** · `a` · too different to show line by line',
        '>',
        '> 📄 **Text before / after** · `b` · different only in line endings, a final newline or a byte-order mark · 1 more, named in the Renders section',
      ].join('\n'),
    );
    expect(body).not.toMatch(/0 lines|<summary>Diff<\/summary>/);
  });

  it('says a tagged QA still is from before later edits, and never shows it as current', () => {
    const still = (flow: string, sha: string): EvidenceEntry => ({
      file: `${flow}.step2-choose.png`,
      kind: 'screenshot',
      flow,
      passed: true,
      sourceHead: HEAD,
      dirty: false,
      tree: 'd'.repeat(40),
      sha256: sha.repeat(64),
      bytes: 10,
      capturedAt: '2026-12-14T00:00:00.000Z',
      step: { number: 2, title: 'Choose the tile', claims: ['C1'] },
    });
    const [old, now] = [still('logo', 'e'), still('menu', 'f')];
    const how = 'recorded before later edits to `src/a.tsx`';
    const refs = new Map([
      ['e'.repeat(12), URL_A],
      ['f'.repeat(12), `${URL_A}f`],
    ]);
    const shows = (plan: Partial<MediaPlan>, head = HEAD, sent = refs) => {
      const qa = renderQaSection({ picks: [], notes: [], left: [], ...plan }, sent, HEAD);
      return refreshClaims(withSection('qa', shipped(), qa), head);
    };
    const older = new Map([['logo', how]]);
    const body = shows({ picks: [old], older });
    expect(body).toContain(`> ⚠️ **Shown on earlier code** · [logo step 2](${URL_A}) · ${how}\n`);
    expect(body).toContain('| tested · shown on earlier code in logo step 2 |');
    // Beside a current still the claim is shown, and the older one still says what it is.
    expect(shows({ picks: [old, now], older })).toContain(
      `> 📸 **Shown** · [logo step 2](${URL_A}) · ${how}, [menu step 2](${URL_A}f)\n`,
    );
    // A push made outside ship leaves the section as it was written for the head before it.
    expect(shows({ picks: [now] }, 'c'.repeat(40))).toContain(
      `> ⚠️ **Shown on earlier code** · [menu step 2](${URL_A}f) · from \`${HEAD.slice(0, 12)}\`, before the latest push`,
    );
    const left = [{ entry: old, reason: 'its flow failed' }];
    expect(shows({ left })).toContain(
      '> ⚠️ **Not shown** · logo step 2 is not in the PR: its flow failed',
    );
    // Another flow's still for the same claim, still uploading, is what the claim says.
    const pending = new Map([['f'.repeat(12), './menu.step2-choose.png']]);
    expect(shows({ picks: [now], left }, HEAD, pending)).toContain(
      'its QA still is still being uploaded',
    );
  });

  it('drops a pasted claim region from caller text before ship writes it', () => {
    const pasted = `${refreshClaims(shipped(), HEAD).split('<!-- devkit:evidence:begin -->')[0]}`;
    expect(callerText(pasted)).not.toContain('devkit:evidence:claim');
    expect(callerText(pasted).trimEnd()).toBe(BODY.trimEnd());
  });
});

describe('finalBody', () => {
  it('leaves out the reviewer notes, then shortens claim regions, to fit GitHub’s limit', () => {
    const notes = [
      '<!-- devkit:evidence:notes:begin -->',
      'x'.repeat(BODY_LIMIT),
      '<!-- devkit:evidence:notes:end -->',
    ].join('\n');
    const body = finalBody(withSection('notes', shipped(), notes), HEAD);
    expect(body.length).toBeLessThanOrEqual(BODY_LIMIT);
    expect(body).toContain(
      "Reviewer notes</b> · left out: the PR body reached GitHub's size limit",
    );
    expect(body).toContain('<!-- devkit:evidence:claim:C1:begin -->');
    expect(() => finalBody('y'.repeat(BODY_LIMIT + 1), HEAD)).toThrow(/over GitHub's 65,536 limit/);
  });

  it('shortens the claim regions when the body still does not fit, keeping every caller byte', () => {
    const base = shipped();
    const compact = refreshClaims(base, HEAD, true).length;
    expect(refreshClaims(base, HEAD).length).toBeGreaterThan(compact);
    const filler = `${'z'.repeat(BODY_LIMIT - compact - 2)}\n\n`;
    const body = finalBody(`${filler}${base}`, HEAD);
    expect(body.length).toBeLessThanOrEqual(BODY_LIMIT);
    expect(body.startsWith(filler)).toBe(true);
    expect(body).toContain('> ✅ **Tested** · 1 test fails on the base and passes on the head');
    expect(body).not.toContain('· on the base: `expected "circle" to be "tile"`');
  });
});

describe('testsDataLine', () => {
  const stored = (line: string | null) =>
    JSON.parse((line ?? '').slice('<!-- devkit:evidence:tests '.length, -' -->'.length));

  it('keeps two tests apart when only their bounded names match', () => {
    const red = [
      test('a.test.ts', 'handles input', 'passed', undefined, 'handles  input'),
      test('a.test.ts', 'handles input', 'failed', 'was wrong', 'handles input'),
    ];
    const green = [
      test('a.test.ts', 'handles input', 'failed', 'now wrong', 'handles  input'),
      test('a.test.ts', 'handles input', 'passed', undefined, 'handles input'),
    ];
    const evidence: RegressionEvidence = { ...EVIDENCE, red: operand(red), green: operand(green) };
    const body = '### C1 · Input is handled\nTests: `a.test.ts`\n';
    const out = refreshClaims(
      `${body}\n${renderEvidenceBlock(OUTCOME, null, undefined, testsDataLine(evidence, HEAD, parseClaims(body)))}\n`,
      HEAD,
    );
    expect(out).toContain('> ❌ **Fails on the head** · 1 test fails');
    expect(out).toContain('- `handles input` fails on the head: `now wrong`');
  });

  it('stays within its size once escaped, and lists only the files of tests it kept', () => {
    const many = Array.from({ length: 300 }, (_, i) =>
      test(`f${i}.test.ts`, `t${i}`, 'failed', '<b>'.repeat(60)),
    );
    const evidence: RegressionEvidence = { ...EVIDENCE, red: operand(many), green: operand(many) };
    const line = testsDataLine(evidence, HEAD, []);
    expect(line?.length).toBeLessThanOrEqual(12_000);
    const { files, tests, omitted } = stored(line);
    expect(omitted).toBe(300 - tests.length);
    expect(files).toHaveLength(tests.length);
  });
});
