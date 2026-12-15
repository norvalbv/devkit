import { fromMarkdown } from 'mdast-util-from-markdown';
import { describe, expect, it } from 'vitest';
import {
  MAX_FAILURES,
  type RegressionEvidence,
  type RegressionFailureSummary,
  type RegressionOperandEvidence,
} from '../../baseline-status/regression/evidence.mts';
import {
  callerText,
  carryEvidenceBlock,
  clip,
  EVIDENCE_BEGIN,
  EVIDENCE_END,
  readEvidenceBlock,
  renderEvidenceBlock,
  SUMMARY_BEGIN,
  SUMMARY_END,
  upsertEvidenceBlock,
  VERDICT_SLOT,
  withoutClaimRegions,
} from './block.mts';
import { type EvidenceOutcome, notRun, outcomeFromRegression } from './outcome.mts';

const HEAD = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
const QAVIS = '<!-- qavis:start -->\nqa passed\n<!-- qavis:end -->';

function operand(sha: string, exitCode: number, failed: number): RegressionOperandEvidence {
  return {
    requestedRef: sha,
    sha,
    exitCode,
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
    testCounts: { total: 1, passed: 1 - failed, failed, skipped: 0, todo: 0 },
    failures: failed
      ? [{ fullName: 'value is fixed', message: 'expected <!-- devkit:evidence:end --> $& here' }]
      : [],
    fileErrors: [],
  };
}

const evidence: RegressionEvidence = {
  schema: 4,
  status: 'captured',
  createdAt: '2026-10-10T00:00:00.000Z',
  reason: '1 of 1 red-failing tests passed on green',
  command: {
    argv: ['vitest', 'run', 'src/value.test.mjs'],
    callerPrefix: '',
    vitestReport: 'r.json',
  },
  red: operand('c'.repeat(40), 1, 1),
  green: operand(HEAD, 0, 0),
  dependency: { source: null, mutableStoreException: false },
  cleanup: { redCloneRemoved: true, greenCloneRemoved: true },
  callerBoundarySamples: { beforeSha256: 'x', afterSha256: 'x', matched: true },
};

const captured: EvidenceOutcome = {
  status: 'captured',
  reason: null,
  detail: evidence.reason,
  headSha: HEAD,
  baseSha: BASE,
};

describe('evidence block', () => {
  it('records both SHAs, the command, both runs and their counts, and reads back', () => {
    const block = renderEvidenceBlock(captured, evidence);

    expect(block.startsWith(EVIDENCE_BEGIN)).toBe(true);
    expect(block.endsWith(EVIDENCE_END)).toBe(true);
    expect(block).toContain(`Head \`${HEAD.slice(0, 12)}\` · base \`${BASE.slice(0, 12)}\``);
    expect(block).toContain('| red | PR test files on the PR base | 1 | 0 | 1 | 0 |');
    expect(block).toContain('| green | PR head | 0 | 1 | 0 | 0 |');
    expect(block).toContain('"src/value.test.mjs"');
    expect(block).toContain('not proof of causality');
    expect(block).toContain(`${VERDICT_SLOT}\n`);
    expect(readEvidenceBlock(`intro\n\n${block}\n`, HEAD)).toEqual({ ...captured, stale: false });
  });

  it('reads a block produced at another head as stale', () => {
    const block = renderEvidenceBlock(captured, evidence);
    expect(readEvidenceBlock(block, 'f'.repeat(40))?.stale).toBe(true);
  });

  it('lists each green failure and green file error, bounded like the red ones', () => {
    const fileError = { fullName: '<checkout>/src/extra.test.mjs', message: 'x'.repeat(400) };
    const green = { ...operand(HEAD, 1, 1), fileErrors: [fileError] };
    const block = renderEvidenceBlock(captured, { ...evidence, green });
    expect(block).toContain('<summary>Failed on green (1 test)</summary>');
    expect(block).toContain('- `<checkout>/src/extra.test.mjs`: `' + 'x'.repeat(239) + '…`');
    expect(block).toContain('<summary>Did not load on green (1 file)</summary>');
    expect(renderEvidenceBlock(captured, evidence)).not.toContain('Failed on green');
  });

  it('names the abstention reason and renders no runs when nothing was captured', () => {
    const block = renderEvidenceBlock(notRun('docs-only', 'only Markdown', HEAD, BASE), null);
    expect(block).toContain(
      '<details><summary>⏭️ <b>Regression evidence</b> · not-run (docs-only): only Markdown</summary>',
    );
    expect(block).not.toContain('| red |');
    expect(readEvidenceBlock(block, HEAD)?.reason).toBe('docs-only');
  });

  it('prints the verdict line and records every reason in the data line', () => {
    const mergeVerdict = {
      verdict: 'human-review' as const,
      reasons: [
        { code: 'over-size' as const, detail: '60/50 lines' },
        { code: 'captured-proof' as const },
      ],
    };
    const line = '**Merge verdict:** 🟡 human-review · advisory';
    const reasons = ['**over-size:** 60/50 lines'];
    const block = renderEvidenceBlock(captured, evidence, { line, reasons, verdict: mergeVerdict });

    expect(block).toContain(`\n${line} ${VERDICT_SLOT}\n- **over-size:** 60/50 lines\n\n`);
    expect(readEvidenceBlock(block, HEAD)).toEqual({ ...captured, mergeVerdict, stale: false });
  });

  it('shows the verdict and its reasons, and collapses the runs under a one-line status', () => {
    const line = '**Merge verdict:** 🟡 human-review · advisory';
    const reasons = ['**over-size:** 60/50 lines', '**decision-record**'];
    const block = renderEvidenceBlock(captured, evidence, { line, reasons });
    const nodes = fromMarkdown(block).children;
    const html = nodes.flatMap((node) => (node.type === 'html' ? [node.value] : []));

    expect(nodes.find((node) => node.type === 'heading')).toMatchObject({ depth: 2 });
    expect(nodes.find((node) => node.type === 'list')).toMatchObject({
      children: [{ type: 'listItem' }, { type: 'listItem' }],
    });
    expect(html).toContain(
      `<details><summary>✅ <b>Regression evidence</b> · captured: ${evidence.reason}</summary>`,
    );
    expect(block).toMatch(
      /Regression evidence.*<\/summary>\n\nHead [^]*\| red \|[^]*causality[^]*<\/details>/,
    );
  });

  it('keeps an unavailable verdict on one line, with no data, and never ends the block', () => {
    const line = `**Merge verdict:** unavailable (git failed\n${EVIDENCE_END} <!-- x -->)`;
    const block = renderEvidenceBlock(captured, evidence, { line });

    expect(block).toContain('\n**Merge verdict:** unavailable (git failed &lt;!--');
    expect(block.split(EVIDENCE_END)).toHaveLength(2);
    expect(readEvidenceBlock(block, HEAD)).toEqual({ ...captured, stale: false });
  });

  it('renders the verdict line as markdown, not as a raw HTML block', () => {
    const line = '**Merge verdict:** policy (dependency) · advisory';
    const nodes = fromMarkdown(renderEvidenceBlock(captured, evidence, { line })).children;
    const html = nodes.flatMap((node) => (node.type === 'html' ? [node.value] : []));
    const lead = nodes.find((node) => node.type === 'paragraph');

    expect(html.join('\n')).not.toContain('Merge verdict');
    expect(lead?.type === 'paragraph' && lead.children[0]).toMatchObject({
      type: 'strong',
      children: [{ type: 'text', value: 'Merge verdict:' }],
    });
  });

  it('collapses each red list under a counted summary and lists every entry it kept', () => {
    const failures = [
      { fullName: 'a `b` c', message: 'boom\n\n  at x' },
      { fullName: '`edge`', message: ' ' },
      { fullName: 'three', message: 'x' },
      { fullName: 'four', message: 'x' },
    ];
    const gone = { fullName: 'gone.test.mjs', message: 'Cannot find module' };
    const testCounts = { total: 8, passed: 2, failed: 6, skipped: 0, todo: 0 };
    const render = (fileErrors: RegressionFailureSummary[]) =>
      renderEvidenceBlock(captured, {
        ...evidence,
        red: { ...evidence.red, testCounts, failures, fileErrors },
      });

    expect(render([gone])).toContain(
      '<details><summary>Failed on red (6 tests)</summary>\n\n' +
        '- ``a `b` c``: `boom at x`\n- `` `edge` ``: `  `\n- `three`: `x`\n- `four`: `x`\n' +
        '- … and 2 more\n\n</details>\n',
    );
    expect(render([gone])).toContain(
      "<details><summary>Did not load on red (1 file): red's counts leave out the tests inside" +
        '</summary>\n\n- `gone.test.mjs`: `Cannot find module`\n\n</details>\n',
    );
    const capped = render(Array<RegressionFailureSummary>(MAX_FAILURES).fill(gone));
    expect(capped).toContain(`<summary>Did not load on red (${MAX_FAILURES}+ files):`);
    expect(capped.split('- `gone.test.mjs`')).toHaveLength(MAX_FAILURES + 1);
  });

  it('prints the describe titles every red failure shares once, above the list', () => {
    const failed = (title: string) => ({
      fullName: `grid stop ${title}`,
      message: 'boom',
      path: ['grid', 'stop', title],
    });
    const render = (failures: RegressionFailureSummary[]) =>
      renderEvidenceBlock(captured, { ...evidence, red: { ...evidence.red, failures } });

    expect(render([failed('x codex'), failed('x acp')])).toContain(
      '<details><summary>Failed on red (1 test)</summary>\n\n' +
        'Each test listed is under `grid › stop`\n\n- `x codex`: `boom`\n- `x acp`: `boom`\n',
    );
    const other = { fullName: 'grid start y', message: 'boom', path: ['grid', 'start', 'y'] };
    expect(render([failed('x codex'), other])).toContain(
      'Each test listed is under `grid`\n\n- `stop › x codex`: `boom`\n- `start › y`: `boom`\n',
    );
    const unnamed = { fullName: 'loose', message: 'boom' };
    expect(render([failed('x codex'), unnamed])).toContain(
      '(1 test)</summary>\n\n- `grid stop x codex`',
    );
    expect(render([failed('x codex')])).toContain('(1 test)</summary>\n\n- `grid stop x codex`');
  });

  it('keeps marker text and comment closers in content from ending the block or its data', () => {
    const hostile = { ...captured, detail: 'boom --> <!-- devkit:evidence:end --> tail' };
    const block = renderEvidenceBlock(hostile, evidence);

    expect(block.split(EVIDENCE_END)).toHaveLength(2);
    expect(block.split(EVIDENCE_BEGIN)).toHaveLength(2);
    expect(readEvidenceBlock(block, HEAD)?.detail).toBe(hostile.detail);
  });

  it('replaces the block in place, keeping caller text and a qavis block byte for byte', () => {
    const old = renderEvidenceBlock({ ...captured, headSha: 'f'.repeat(40) }, null);
    const body = `## Problem\n\nx $& y\n\n${old}\n\n${QAVIS}\n`;
    const next = renderEvidenceBlock(captured, evidence);

    const updated = upsertEvidenceBlock(body, next);

    expect(updated).toBe(`## Problem\n\nx $& y\n\n${next}\n\n${QAVIS}\n`);
    expect(upsertEvidenceBlock('', next)).toBe(`${next}\n`);
    expect(upsertEvidenceBlock('text\n\n', next)).toBe(`text\n\n${next}\n`);
  });

  it('treats markers quoted inline in prose as text, never as the block', () => {
    const prose = `Ship writes between \`${EVIDENCE_BEGIN}\` and \`${EVIDENCE_END}\` in the body.\n`;
    const block = renderEvidenceBlock(captured, evidence);

    expect(readEvidenceBlock(prose, HEAD)).toBeNull();
    expect(upsertEvidenceBlock(prose, block)).toBe(`${prose}\n${block}\n`);
    expect(upsertEvidenceBlock(`${prose}\n${block}\n`, block)).toBe(`${prose}\n${block}\n`);
  });

  it('drops a pasted block from caller text and defuses a stray marker', () => {
    const pasted = renderEvidenceBlock(captured, evidence);
    const cleaned = callerText(`keep\n${pasted}\nquote <!-- devkit:evidence:begin --> here`);

    expect(cleaned).not.toContain(EVIDENCE_BEGIN);
    expect(cleaned.startsWith('keep\n\nquote ')).toBe(true);
    expect(readEvidenceBlock(cleaned, HEAD)).toBeNull();
  });

  it('carries the PR block into an explicit replacement body', () => {
    const current = `old text\n\n${renderEvidenceBlock(captured, evidence)}\n`;
    const block = renderEvidenceBlock(captured, evidence);

    expect(carryEvidenceBlock('new text\n', current)).toBe(`new text\n\n${block}\n`);
    expect(carryEvidenceBlock('new text\n', 'no block')).toBe('new text\n');
  });

  it('reads an absent or malformed block as null', () => {
    expect(readEvidenceBlock('plain body', HEAD)).toBeNull();
    const broken = `${EVIDENCE_BEGIN}\n<!-- devkit:evidence:data {"status":"proved"} -->\n${EVIDENCE_END}`;
    expect(readEvidenceBlock(broken, HEAD)).toBeNull();
  });
});

describe('evidence outcome from a regression capture', () => {
  const skippedGreen = {
    ...evidence.green,
    testCounts: { total: 1, passed: 0, failed: 0, skipped: 1, todo: 0 },
  };
  it.each([
    ['a capture stays captured', evidence, { status: 'captured', reason: null }],
    [
      'a red build failure stays inconclusive',
      { ...evidence, status: 'inconclusive' as const, reason: 'red failed only at file level' },
      { status: 'inconclusive', reason: null, detail: 'red failed only at file level' },
    ],
    [
      'tests that all skip on this host abstain',
      {
        ...evidence,
        status: 'inconclusive' as const,
        reason: 'expected red nonzero',
        green: skippedGreen,
      },
      { status: 'not-run', reason: 'platform-skipped' },
    ],
  ])('%s', (_case, capture, expected) => {
    expect(outcomeFromRegression(capture, HEAD, BASE)).toMatchObject({
      ...expected,
      headSha: HEAD,
      baseSha: BASE,
    });
  });
});

describe('withoutClaimRegions', () => {
  it('never lets a stray begin marker take the caller text before a real region with it', () => {
    const table = `${SUMMARY_BEGIN}\n| | Claim | Evidence |\n${SUMMARY_END}\n\n`;
    const region =
      '<!-- devkit:evidence:claim:C1:begin -->\n> ✅ **Tested**\n<!-- devkit:evidence:claim:C1:end -->';
    const body = `Intro ${SUMMARY_BEGIN}\nkeep me\n${table}### C1 · x\n<!-- devkit:evidence:claim:C1:begin -->\nand me\n${region}`;
    const kept = withoutClaimRegions(body);
    expect([kept.includes('keep me'), kept.includes('and me'), kept.includes('Tested')]).toEqual([
      true,
      true,
      false,
    ]);
  });
});

describe('clip', () => {
  it('cuts by code point, so an emoji at the cut is kept whole or left out', () => {
    expect(clip('😀😀😀', 2)).toBe('😀…');
    expect(clip('a😀b', 2)).toBe('a…');
    expect(clip('short', 10)).toBe('short');
  });
});
