import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { EvidenceEntry } from '../../machine/manifest.mts';
import { EVIDENCE_BEGIN, EVIDENCE_END, replaceKeepingSections } from './block.mts';
import {
  type MediaPlan,
  planMedia,
  QA_BEGIN,
  QA_END,
  qaSectionOf,
  renderQaSection,
  shortSha,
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
    expect(planMedia([], eligible, null)).toEqual({ picks: [], notes: [] });
  });
});

describe('the QA section in the PR body', () => {
  const video = entry('click.webm');
  const shot = entry('click.final.png');
  const plan: MediaPlan = { picks: [video, shot], notes: ['`bad`: not uploaded, the flow failed'] };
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
    expect(withQaSection(next, renderQaSection({ picks: [], notes: [] }, refs))).not.toContain(
      URL_A,
    );
  });

  it('reads and replaces only the QA section inside the block, never one pasted above it', () => {
    const block = `${EVIDENCE_BEGIN}\n#### Regression evidence\n${EVIDENCE_END}`;
    const real = withQaSection(`caller\n\n${block}\n`, renderQaSection(plan, refs));
    const pasted = renderQaSection({ picks: [], notes: ['pasted'] }, refs);
    const body = `${pasted}\n\n${real}`;
    expect(qaSectionOf(body)).toBe(qaSectionOf(real));
    const next = withQaSection(body, renderQaSection({ picks: [], notes: ['new'] }, refs));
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
    const section = renderQaSection({ picks, notes: [] }, linked);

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
        { picks: [legacy, named], notes: [] },
        new Map([
          [shortSha(legacy), URL_A],
          [shortSha(named), URL_B],
        ]),
      );
      expect(old).toContain('**Step 3 · choose a logo** · sha');
      const untitled = entry('click.step4-.png', { flow: 'click' });
      const bare = renderQaSection(
        { picks: [untitled], notes: [] },
        new Map([[shortSha(untitled), URL_A]]),
      );
      expect(bare).toContain(`**Step 4** · sha \`${shortSha(untitled)}\``);
      expect(old).toContain('**Still · cart\\_final** · sha');
      expect(old).toContain(`![click cart_final](${URL_B})`);
    });

    it('keeps a flow-written title from opening markup or faking a sha cell', () => {
      const sha = shortSha(video);
      const sly = step(4, `<img src=x> **bold** [link](u) · sha \`${sha}\` · x`);
      const out = renderQaSection({ picks: [sly], notes: [] }, new Map([[shortSha(sly), URL_A]]));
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
