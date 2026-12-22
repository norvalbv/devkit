import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { EvidenceEntry } from '../../machine/manifest.mts';
import { EVIDENCE_BEGIN, EVIDENCE_END, replaceKeepingSections } from './block.mts';
import {
  inlineText,
  type MediaPlan,
  planMedia,
  QA_BEGIN,
  QA_END,
  qaSectionOf,
  renderQaSection,
  renderRendersSection,
  planText,
  shortSha,
  TEXT_CAP,
  textRender,
  textState,
  uploadedMedia,
  withQaSection,
} from './media.mts';

const MB = 1024 * 1024;

function entry(file: string, overrides: Partial<EvidenceEntry> = {}): EvidenceEntry {
  const kind = file.endsWith('.webm') ? 'video' : 'screenshot';
  return {
    file,
    kind,
    flow: file.replace(/(\.[a-z0-9]+)?\.(webm|png)$/, ''),
    passed: true,
    sourceHead: 'a'.repeat(40),
    dirty: false,
    tree: 'b'.repeat(40),
    sha256: createHash('sha256').update(file).digest('hex'),
    bytes: 2048,
    capturedAt: '2026-10-23T00:00:00.000Z',
    ...overrides,
  };
}

const eligible = () => null;
const URL_A = 'https://github.com/user-attachments/assets/aaaa-1111';
const URL_B = 'https://github.com/user-attachments/assets/bbbb-2222';

describe('planMedia: what is apt to upload', () => {
  it("takes each passing flow's video and every still its run took", () => {
    const entries = [
      entry('click.start.png'),
      entry('click.webm'),
      entry('click.step1-go.png', { flow: 'click' }),
    ];
    expect(planMedia(entries, eligible, null).picks.map((e) => e.file)).toEqual([
      'click.webm',
      'click.start.png',
      'click.step1-go.png',
    ]);
  });

  /** A flow of seven steps: its video and seven stills. */
  const sevenSteps = (flow: string) => [
    entry(`${flow}.webm`),
    ...Array.from({ length: 7 }, (_, i) => entry(`${flow}.step${i + 1}-x.png`, { flow })),
  ];

  it('uploads two seven-step flows whole, shown flow by flow', () => {
    const plan = planMedia([...sevenSteps('a'), ...sevenSteps('b')], eligible, null);
    expect(plan.picks.map((e) => e.file)).toEqual(
      [...sevenSteps('a'), ...sevenSteps('b')].map((e) => e.file),
    );
    expect(plan.notes).toEqual([]);
  });

  it("never drops a flow's video for another flow's stills, and trims the stills evenly", () => {
    const flows = ['a', 'b', 'c'];
    const plan = planMedia(flows.flatMap(sevenSteps), eligible, null);
    const picked = (flow: string, kind: string) =>
      plan.picks.filter((e) => e.flow === flow && e.kind === kind).length;
    expect(flows.map((flow) => picked(flow, 'video'))).toEqual([1, 1, 1]);
    expect(flows.map((flow) => picked(flow, 'screenshot'))).toEqual([5, 4, 4]);
    expect(plan.notes).toHaveLength(8);
    expect(plan.notes[0]).toBe('`b.step5-x.png`: not uploaded, over 16 files');
  });

  it('falls back to at most four screenshots when no flow has a video', () => {
    const shots = ['a.1.png', 'a.2.png', 'a.3.png', 'a.4.png', 'a.5.png'].map((f) =>
      entry(f, { flow: 'a' }),
    );
    expect(planMedia(shots, eligible, null).picks).toHaveLength(4);
  });

  it('picks per flow, so a screenshot-only flow beside a flow with a video is still uploaded', () => {
    const entries = [
      entry('a.webm'),
      entry('a.final.png'),
      entry('b.start.png'),
      entry('b.final.png'),
    ];
    expect(planMedia(entries, eligible, null).picks.map((e) => e.file)).toEqual([
      'a.webm',
      'a.final.png',
      'b.start.png',
      'b.final.png',
    ]);
  });

  it("keeps a left-out flow's claim-tagged stills, with why, for their claims to say so", () => {
    const tagged = entry('old.step1-x.png', {
      flow: 'old',
      step: { number: 1, title: 'x', claims: ['C1'] },
    });
    const why = () => 'it ran different code';
    expect(planMedia([entry('old.webm', { flow: 'old' }), tagged], why, null).left).toEqual([
      { entry: tagged, reason: 'it ran different code' },
    ]);
  });

  it('never uploads a failed or ineligible flow, and says why', () => {
    const entries = [
      entry('bad.webm', { flow: 'bad', passed: false }),
      entry('old.webm', { flow: 'old' }),
      entry('ok.webm', { flow: 'ok' }),
    ];
    const why = (e: EvidenceEntry) => (e.flow === 'old' ? 'it ran different code' : null);
    const plan = planMedia(entries, why, null);
    expect(plan.picks.map((e) => e.flow)).toEqual(['ok']);
    expect(plan.notes).toEqual([
      '`bad`: not uploaded, the flow failed',
      '`old`: not uploaded, it ran different code',
    ]);
  });

  it('leaves out files over the size limit and past sixteen files, naming each', () => {
    const big = entry('big.webm', { flow: 'big', bytes: 9.5 * MB });
    const many = Array.from({ length: 17 }, (_, i) => entry(`f${i}.webm`, { flow: `f${i}` }));
    const plan = planMedia([big, ...many], eligible, null);
    expect(plan.picks).toHaveLength(16);
    expect(plan.notes[0]).toBe('`big.webm`: not uploaded, 9.5 MB is over the 9.0 MB limit');
    expect(plan.notes[1]).toBe('`f16.webm`: not uploaded, over 16 files');
  });

  it('says a UI change recorded nothing only when there is no capture at all', () => {
    expect(planMedia([], eligible, 'UI paths changed: src/a.tsx').notes[0]).toMatch(
      /^UI changed \(UI paths changed: src\/a\.tsx\); no QA capture recorded/,
    );
    expect(planMedia([], eligible, null)).toEqual({ picks: [], notes: [], left: [] });
  });
});

describe('the QA section in the PR body', () => {
  const video = entry('click.webm');
  const shot = entry('click.final.png');
  const plan: MediaPlan = {
    picks: [video, shot],
    notes: ['`bad`: not uploaded, the flow failed'],
    left: [],
  };
  const refs = new Map([
    [shortSha(video), URL_A],
    [shortSha(shot), URL_B],
  ]);

  it('reads back the uploaded URL of each capture by its short sha', () => {
    const section = renderQaSection(plan, refs);
    expect(section).toContain('ran the code this PR ships');
    expect(section).toContain('flow passed');
    expect(uploadedMedia(withQaSection('', section))).toEqual(refs);
  });

  it('reads the bare URL gh leaves for a video as well as an image link', () => {
    const section = renderQaSection(plan, refs).replace(`![click video](${URL_A})`, URL_A);
    expect(uploadedMedia(withQaSection('', section)).get(shortSha(video))).toBe(URL_A);
  });

  it('renders only captures that have a ref yet', () => {
    const section = renderQaSection(plan, new Map([[shortSha(video), './x.webm']]));
    expect(section).toContain('![click video](./x.webm)');
    expect(section).not.toContain('click.final.png');
  });

  it('goes inside the evidence block before its data line, leaving caller text untouched', () => {
    const body = `caller text\n\n${EVIDENCE_BEGIN}\n#### Regression evidence\n<!-- devkit:evidence:data {} -->\n${EVIDENCE_END}\n`;
    const next = withQaSection(body, renderQaSection(plan, refs));
    expect(next.startsWith('caller text\n\n')).toBe(true);
    const qa = next.indexOf('<b>QA capture</b>');
    expect(qa).toBeGreaterThan(-1);
    expect(qa).toBeLessThan(next.indexOf('<!-- devkit:evidence:data'));
    expect(
      withQaSection(next, renderQaSection({ picks: [], notes: [], left: [] }, refs)),
    ).not.toContain(URL_A);
  });

  it('reads and replaces only the QA section inside the block, never one pasted above it', () => {
    const block = `${EVIDENCE_BEGIN}\n#### Regression evidence\n${EVIDENCE_END}`;
    const real = withQaSection(`caller\n\n${block}\n`, renderQaSection(plan, refs));
    const pasted = renderQaSection({ picks: [], notes: ['pasted'], left: [] }, refs);
    const body = `${pasted}\n\n${real}`;
    expect(qaSectionOf(body)).toBe(qaSectionOf(real));
    const next = withQaSection(
      body,
      renderQaSection({ picks: [], notes: ['new'], left: [] }, refs),
    );
    expect(next.startsWith(`${pasted}\n\n`)).toBe(true);
    expect(qaSectionOf(next)).toContain('new');
  });

  it('opens a block of its own (no regression heading) when the PR has none', () => {
    const next = withQaSection('caller text', renderQaSection(plan, refs));
    expect(next).toContain(EVIDENCE_BEGIN);
    expect(next).not.toContain('Regression evidence');
  });

  describe('each capture labelled by what it shows', () => {
    const step = (n: number, title: string, claims: string[] = []) =>
      entry(`click.step${n}-x.png`, { flow: 'click', step: { number: n, title, claims } });
    const steps = [step(1, 'Open the wizard'), step(2, 'Pick the tile shape', ['C3', 'C1'])];
    const other = entry('cart.webm', { flow: 'cart', sourceHead: 'c'.repeat(40) });
    const picks = [video, ...steps, other];
    const linked = new Map(picks.map((e, i) => [shortSha(e), `${URL_A}${i}`]));
    const section = renderQaSection({ picks, notes: [], left: [] }, linked);

    it('names each still by its step number, title and the claims it shows', () => {
      expect(section).toContain(`**Step 1 · Open the wizard** · sha \`${shortSha(steps[0])}\``);
      expect(section).toContain(
        `**Step 2 · Pick the tile shape** · shows \`C3\`, \`C1\` · sha \`${shortSha(steps[1])}\``,
      );
      expect(section).toContain(`**Video** · sha \`${shortSha(video)}\``);
      expect(section).toContain(`![click step 2](${URL_A}2)`);
    });

    it("says each flow's provenance once, above its captures", () => {
      expect(section.match(/ran the code this PR ships/g)).toHaveLength(2);
      const cart = section.indexOf(
        `**cart** · ran the code this PR ships · HEAD \`${'c'.repeat(12)}\``,
      );
      expect(section.indexOf('**click** · ran the code')).toBeLessThan(
        section.indexOf('**Video**'),
      );
      expect(cart).toBeGreaterThan(section.indexOf('**Step 2'));
    });

    it('says which flows were recorded on earlier code, above them and in the collapsed line', () => {
      const older = new Map([['cart', 'recorded before later edits to `src/a.tsx`']]);
      const mixed = renderQaSection({ picks, notes: [], left: [], older }, linked, 'd'.repeat(40));
      expect(mixed).toContain('**cart** · recorded before later edits to `src/a.tsx` · HEAD');
      expect(mixed).toContain(
        `**click** · ran the code this PR ships at \`${'d'.repeat(12)}\` · HEAD`,
      );
      expect(mixed).toContain('2 flows passed · 1 not of the code this PR ships · 2 videos');
    });

    it('counts videos and stills, and lists the claims shown, in its collapsed line', () => {
      expect(section).toContain(
        '🎬 <b>QA capture</b> · 2 flows passed · 2 videos + 2 stills · shows C1, C3</summary>',
      );
    });

    it('still reads back every URL, from this layout and from the one before it', () => {
      expect(uploadedMedia(withQaSection('', section))).toEqual(linked);
      const earlier = [
        `**click** · screenshot · 2 KB · sha \`${shortSha(shot)}\` · ran the code this PR ships · HEAD \`aaa\` · flow passed`,
        '',
        `![click screenshot](${URL_B})`,
      ].join('\n');
      const body = withQaSection('', `${QA_BEGIN}\n${earlier}\n${QA_END}`);
      expect(uploadedMedia(body)).toEqual(new Map([[shortSha(shot), URL_B]]));
    });

    it('titles a still recorded before steps were kept from its file name', () => {
      const legacy = entry('click.step3-choose-a-logo.png', { flow: 'click' });
      const named = entry('click.cart_final.png', { flow: 'click' });
      const old = renderQaSection(
        { picks: [legacy, named], notes: [], left: [] },
        new Map([
          [shortSha(legacy), URL_A],
          [shortSha(named), URL_B],
        ]),
      );
      expect(old).toContain('**Step 3 · choose a logo** · sha');
      const untitled = entry('click.step4-.png', { flow: 'click' });
      const bare = renderQaSection(
        { picks: [untitled], notes: [], left: [] },
        new Map([[shortSha(untitled), URL_A]]),
      );
      expect(bare).toContain(`**Step 4** · sha \`${shortSha(untitled)}\``);
      expect(old).toContain('**Still · cart\\_final** · sha');
      expect(old).toContain(`![click cart_final](${URL_B})`);
    });

    it('keeps a flow-written title from opening markup or faking a sha cell', () => {
      const sha = shortSha(video);
      const sly = step(4, `<img src=x> **bold** [link](u) · sha \`${sha}\` · x`);
      const out = renderQaSection(
        { picks: [sly], notes: [], left: [] },
        new Map([[shortSha(sly), URL_A]]),
      );
      expect(out).toContain('&lt;img src=x> \\*\\*bold\\*\\* \\[link\\](u) · sha \\`');
      expect(uploadedMedia(withQaSection('', out))).toEqual(new Map([[shortSha(sly), URL_A]]));
    });
  });

  it('survives a re-render of the evidence block', () => {
    const block = `${EVIDENCE_BEGIN}\n#### Regression evidence\nold\n${EVIDENCE_END}`;
    const withQa = withQaSection(`caller\n\n${block}\n`, renderQaSection(plan, refs));
    const rerendered = replaceKeepingSections(withQa, block.replace('old', 'new'));
    expect(rerendered).toContain('new');
    expect(qaSectionOf(rerendered)).toBe(qaSectionOf(withQa));
  });
});

describe('textRender', () => {
  const lines = (n: number) => Array.from({ length: n }, (_, i) => `line ${i}`).join('\n') + '\n';

  it('keeps two lines around each change and marks every skipped run, at the start too', () => {
    const base = lines(12);
    expect(textRender('C2-x.txt', 'C2', base, base.replace('line 6', 'line SIX')).diff).toEqual([
      ' …',
      ' line 4',
      ' line 5',
      '-line 6',
      '+line SIX',
      ' line 7',
      ' line 8',
      ' …',
    ]);
  });

  it('says when the two runs wrote the same text, or only one wrote it', () => {
    expect(textRender('C2-x.txt', 'C2', 'same\n', 'same\n')).toMatchObject({
      same: true,
      diff: [],
    });
    expect(textRender('C2-x.txt', 'C2', null, 'new\n')).toMatchObject({
      before: false,
      after: true,
      diff: ['+new'],
    });
  });

  it('never calls a text the same when only one run wrote it, or when it differs far down', () => {
    expect(textRender('C2-x.txt', 'C2', null, '')).toMatchObject({ same: false, before: false });
    const long = 'a\n'.repeat(20_000);
    expect(textRender('C2-x.txt', 'C2', `${long}x\n`, `${long}y\n`)).toMatchObject({
      same: false,
      diff: [' …', ' a', ' a', '-x', '+y'],
    });
  });

  it('keeps every diff line inside its code block and the claim region it sits in', () => {
    const diff = textRender(
      'C2-x.txt',
      'C2',
      'a\r\nb\r\n',
      'a\rc\n<!-- devkit:evidence:claim:C2:end -->\n',
    ).diff;
    expect(diff.join('\n')).not.toMatch(/\r|<!-- devkit:evidence/);
    expect(diff).toContain('+<!-- devkit\u200b:evidence:claim:C2:end -->');
  });

  it('counts the changed lines before the diff is cut, and gives up on texts too different to diff', () => {
    expect(textRender('C2-x.txt', 'C2', '', lines(60)).changes).toBe(60);
    const many = (prefix: string) =>
      Array.from({ length: 3000 }, (_, i) => `${prefix}${i}`).join('\n');
    const apart = textRender('C2-x.txt', 'C2', many('a'), many('b'));
    expect(apart).toMatchObject({ same: false, changes: 'too-many', diff: [] });
    // Never a count of 0 beside texts too different to diff, in the Renders section or a claim.
    expect(renderRendersSection([], new Map(), [], [apart])).toContain(
      '- `C2-x.txt` · too different to show line by line',
    );
  });

  it('says how two texts differ in one wording, a single line included', () => {
    const state = (before: string | null, after: string | null) =>
      textState(textRender('C2-x.txt', 'C2', before, after));
    expect(state('a\n', 'b\n')).toBe('2 lines removed or added');
    expect(state('a\n', 'a\nb\n')).toBe('1 line removed or added');
    expect(state('a\n', 'a\n')).toBe('the same on the base and the head');
    expect(state(null, 'a\n')).toBe('only the head run wrote it');
    expect(state('a\n', null)).toBe('only the base run wrote it');
  });

  it('never calls texts the same when only their line endings, final newline or BOM differ', () => {
    const ends = 'different only in line endings, a final newline or a byte-order mark';
    for (const [before, after] of [
      ['a\r\nb\r\n', 'a\nb\n'],
      ['a\nb', 'a\nb\n'],
      ['﻿a\n', 'a\n'],
    ])
      expect(textRender('C2-x.txt', 'C2', before, after)).toMatchObject({
        same: false,
        changes: 'line-ends',
        diff: [],
      });
    expect(textState(textRender('C2-x.txt', 'C2', 'a', 'a\n'))).toBe(ends);
    // A line added to a text with no final newline is that one line, not its neighbour re-added.
    expect(textRender('C2-x.txt', 'C2', 'a\nb', 'a\nb\nc').diff).toEqual([' a', ' b', '+c']);
  });

  it('cuts a long changed line around where it differs, never inside an emoji', () => {
    const markup = (value: string) => `<div class="${'x'.repeat(300)}" data-shape="${value}">\n`;
    const [removed, added] = textRender('C2-x.txt', 'C2', markup('circle'), markup('tile')).diff;
    expect([removed.length, added.length]).toEqual([160, 160]);
    expect(removed).toMatch(/^-….*data-shape="circle">$/);
    expect(added).toMatch(/^\+….*data-shape="tile">$/);
    // A control character or devkit marker before the change, made safe on both sides alike.
    for (const lead of ['\u001b[31m', '<!-- devkit:x -->']) {
      const line = (value: string) => `${lead}${'w'.repeat(300)}${value}${'w'.repeat(50)}\n`;
      const cut = textRender('C2-x.txt', 'C2', line('A'), line('B')).diff;
      expect([cut[0].includes('A'), cut[1].includes('B')]).toEqual([true, true]);
    }
    const emoji = `${'😀'.repeat(200)}\n`;
    for (const line of textRender('C2-x.txt', 'C2', null, emoji).diff)
      expect(line).not.toMatch(/\p{Cs}/u);
  });

  it('sizes each text as the renders section writes it, its head stamp included', () => {
    let used = 0;
    const texts = Array.from({ length: 8 }, (_, i) => {
      const planned = planText(`C2-t${i}.txt`, 'C2', {
        ...sides(null, Buffer.from(`${i}\n`)),
        used,
      });
      used += planned.size;
      return planned.render;
    }).filter((render) => render !== null);
    const section = renderRendersSection([], new Map(), [], texts, 'f'.repeat(40));
    const line = section
      .split('\n')
      .find((row) => row.startsWith('<!-- devkit:evidence:renders:texts '));
    expect(texts).toHaveLength(8);
    expect(line?.length).toBeLessThanOrEqual(used);
  });

  it('keeps a byte-order mark when reading a text, so one is never lost to the comparison', () => {
    const sides = (red: string, green: string) => ({
      size: () => 4,
      read: (run: 'red' | 'green') => Buffer.from(run === 'red' ? red : green),
      shown: 0,
      used: 0,
    });
    expect(planText('C2-x.txt', 'C2', sides('﻿a\n', 'a\n')).render).toMatchObject({
      same: false,
      changes: 'line-ends',
    });
  });

  /** Sides whose files are `red` and `green`; reading one past a limit fails the test. */
  const sides = (red: Buffer | null, green: Buffer | null, shown = 0) => ({
    size: (run: 'red' | 'green') => (run === 'red' ? red : green)?.length ?? null,
    read: (run: 'red' | 'green') => {
      const bytes = run === 'red' ? red : green;
      if (!bytes || bytes.length > TEXT_CAP || shown >= 8) throw new Error('read past a limit');
      return bytes;
    },
    shown,
    used: 0,
  });

  it('leaves out a text that is not UTF-8, rather than calling two such texts the same', () => {
    const planned = planText(
      'C2-x.txt',
      'C2',
      sides(Buffer.from([0xff, 0x0a]), Buffer.from([0xfe, 0x0a])),
    );
    expect(planned).toEqual({ render: null, size: 0, why: 'not UTF-8 text' });
  });

  it('never reads a text past the size or count limit', () => {
    const big = Buffer.alloc(TEXT_CAP + 1, 'a');
    expect(planText('C2-x.txt', 'C2', sides(null, big)).why).toBe('over 256 KB');
    expect(planText('C2-x.txt', 'C2', sides(null, Buffer.from('a\n'), 8)).why).toBe('over 8 texts');
  });

  it('shows at most forty diff lines, saying how many more there were', () => {
    const diff = textRender('C2-x.txt', 'C2', '', lines(60)).diff;
    expect(diff).toHaveLength(41);
    expect(diff.at(-1)).toBe(' … 20 more lines');
    // Twenty one-line changes, each with its context: the ` …` marks between them are not lines.
    // A hidden context line that reads `…` is a line all the same, not a skip mark.
    const base = lines(200).replace('line 197\n', '…\n');
    const head = base.replace(/^line (\d*5)$/gm, 'LINE $1');
    expect(textRender('C2-x.txt', 'C2', base, head).diff.at(-1)).toBe(' … 86 more lines');
  });
});

describe('inlineText', () => {
  it('never leaves an @mention live, so flow-written text notifies no one', () => {
    expect(inlineText('ask @someone')).toBe('ask @\u200bsomeone');
  });
});

describe('renders section', () => {
  it('never shows a side the PR left out, even from a URL an older run left', () => {
    const pairs = [
      {
        name: 'C1-tile.png',
        claim: 'C1',
        before: { sha: 'aaaaaaaaaaaa', bytes: 10, left: 'not an image file' },
        after: { sha: 'bbbbbbbbbbbb', bytes: 10 },
      },
    ];
    const refs = new Map([
      ['aaaaaaaaaaaa', `${URL_A}`],
      ['bbbbbbbbbbbb', `${URL_B}`],
    ]);
    const section = renderRendersSection(pairs, refs, []);
    expect(section).not.toContain(URL_A);
    expect(section).toContain(`![C1-tile.png after](${URL_B})`);
  });
});
