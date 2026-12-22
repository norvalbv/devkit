/** The QA-capture section of the evidence block: what `devkit machine run` recorded, the apt part of
 * it uploaded to GitHub through `gh --attach`, and why anything else was left out. */
import { type EvidenceEntry } from '../../machine/manifest.mts';
import { z } from 'zod';
import { claimIdSchema } from '../../machine/manifest.mts';
import {
  commentLine,
  counted,
  details,
  plain,
  readCommentJson,
  sectionBegin,
  sectionEnd,
  sectionOf,
  withSection,
} from './block.mts';
import { textDiff } from './renders/text-diff.mts';

export const QA_BEGIN = sectionBegin('qa');
export const QA_END = sectionEnd('qa');
const ATTACHMENT = /https:\/\/github\.com\/user-attachments\/assets\/[A-Za-z0-9-]+/;
const SHA_CELL = /· sha `([0-9a-f]{12})` ·/;
/** The stills a flow step tagged with PR claims, so each claim's region can show its own. */
const QA_DATA_OPEN = '<!-- devkit:evidence:qa:data ';
const taggedSchema = z.array(
  z.strictObject({
    sha: z.string().regex(/^[0-9a-f]{12}$/),
    flow: z.string(),
    step: z.number().int().positive(),
    title: z.string(),
    claims: z.array(claimIdSchema).min(1),
    /** Why the still is not in the PR: its flow failed, its file changed. */
    left: z.string().optional(),
    /** How its recording differs from the code of `head`; absent when it is current. */
    older: z.string().optional(),
    /** The PR head this section was written for, so a later push can say it is from before. */
    head: z.string().optional(),
  }),
);
/** A still a flow step tagged with PR claims, with its uploaded URL, or null while its upload is
 * still to come. */
export type TaggedStill = z.infer<typeof taggedSchema>[number] & { url: string | null };

const MB = 1024 * 1024;
/** GitHub's free-plan video limit is 10 MB and its image limit 10 MB; the margin covers rounding. */
export const VIDEO_CAP = 9 * MB;
const IMAGE_CAP = 10 * MB;
/** Two flows of seven steps each: both videos and every still. */
const MAX_FILES = 16;
const MAX_SHOTS = 4;

export interface MediaPlan {
  picks: EvidenceEntry[];
  notes: string[];
  /** Claim-tagged stills of flows left out, with why, so their claims say so; every rebuild of a plan
   * carries it, or its still would read as never recorded. */
  left: { entry: EvidenceEntry; reason: string }[];
  /** Flows whose recording is not of the code this PR ships, each with how it differs. */
  older?: ReadonlyMap<string, string>;
}

/** Why a passing capture may not go to this PR, or null when it may. */
export type Ineligible = (entry: EvidenceEntry) => string | null;

export const shortSha = (entry: EvidenceEntry): string => entry.sha256.slice(0, 12);

const megabytes = (bytes: number): string => (bytes / MB).toFixed(1);

/** The flows behind `entries` (in order) that `why` rules out, each with its first reason. */
function ruledOut(entries: EvidenceEntry[], why: Ineligible): Map<string, string> {
  const out = new Map<string, string>();
  for (const entry of entries) {
    const reason = entry.passed ? why(entry) : 'the flow failed';
    if (reason && !out.has(entry.flow)) out.set(entry.flow, reason);
  }
  return out;
}

function sizeNote(entry: EvidenceEntry): string | null {
  const cap = entry.kind === 'video' ? VIDEO_CAP : IMAGE_CAP;
  return entry.bytes > cap
    ? `${megabytes(entry.bytes)} MB is over the ${megabytes(cap)} MB limit`
    : null;
}

/** One flow's apt stills: every one its video's run took, or, with no video, the first 4. */
const flowStills = (flow: EvidenceEntry[]): EvidenceEntry[] => {
  const stills = flow.filter((entry) => entry.kind === 'screenshot');
  return flow.some((entry) => entry.kind === 'video') ? stills : stills.slice(0, MAX_SHOTS);
};

/** Round-robin, so the file limit trims every flow's stills evenly instead of dropping a flow's. */
const interleave = <T,>(lists: T[][]): T[] =>
  lists
    .flatMap((list, at) => list.map((item, turn) => ({ item, turn, at })))
    .sort((a, b) => a.turn - b.turn || a.at - b.at)
    .map(({ item }) => item);

/** The apt set: each eligible flow's video and stills, videos first so the file limit never costs a
 * flow its video. A failed or ineligible flow is never uploaded; a UI change with none says so. */
export function planMedia(
  entries: EvidenceEntry[],
  why: Ineligible,
  uiReason: string | null,
): MediaPlan {
  const out = ruledOut(entries, why);
  const notes = [...out].map(([flow, reason]) => `\`${flow}\`: not uploaded, ${reason}`);
  const usable = entries.filter((entry) => !out.has(entry.flow));
  const flows = [...new Set(usable.map((entry) => entry.flow))];
  const perFlow = flows.map((flow) => usable.filter((entry) => entry.flow === flow));
  const videos = perFlow.flatMap((flow) => flow.filter((entry) => entry.kind === 'video'));
  const wanted = [...videos, ...interleave(perFlow.map(flowStills))];
  const fits = wanted.filter((entry) => sizeNote(entry) === null);
  for (const entry of wanted.filter((e) => sizeNote(e) !== null))
    notes.push(`\`${entry.file}\`: not uploaded, ${sizeNote(entry)}`);
  for (const entry of fits.slice(MAX_FILES))
    notes.push(`\`${entry.file}\`: not uploaded, over ${MAX_FILES} files`);
  if (fits.length === 0 && entries.length === 0 && uiReason)
    notes.push(
      `UI changed (${uiReason}); no QA capture recorded: run \`devkit machine up\`, \`devkit machine run <flow>\`, then \`devkit machine attach <this PR>\``,
    );
  // Shown flow by flow: a stable sort keeps each flow's video ahead of its stills.
  const picks = fits
    .slice(0, MAX_FILES)
    .sort((a, b) => flows.indexOf(a.flow) - flows.indexOf(b.flow));
  const left = entries.flatMap((entry) => {
    const reason = out.get(entry.flow);
    return reason && entry.step?.claims.length ? [{ entry, reason }] : [];
  });
  return { picks, notes, left };
}

/** A flow's captures come from one run, so its provenance is said once, above them. */
function flowLine(entry: EvidenceEntry, older: string | undefined, shipped?: string): string {
  const head = `HEAD \`${entry.sourceHead.slice(0, 12)}\`${entry.dirty ? ' + uncommitted changes' : ''}`;
  const code = shipped
    ? `the code this PR ships at \`${shipped.slice(0, 12)}\``
    : 'the code this PR ships';
  return `**${entry.flow}** · ${older ?? `ran ${code}`} · ${head} · flow passed`;
}

/** A still's file less the `<flow>.` prefix `devkit machine run` names it with. */
const ownName = (entry: EvidenceEntry): string =>
  entry.file.startsWith(`${entry.flow}.`) ? entry.file.slice(entry.flow.length + 1) : entry.file;

/** A step's still file after its `<flow>.` prefix: `step<n>-<slug of its title>.png`. */
const STEP_FILE = /^step(\d+)-([a-z0-9-]*)\.png$/;

/** A still's step, from the manifest; a still recorded before steps were kept has only the slug its
 * file name holds. */
function stepOf(entry: EvidenceEntry): EvidenceEntry['step'] {
  if (entry.step) return entry.step;
  const slugged = STEP_FILE.exec(ownName(entry));
  if (!slugged) return undefined;
  return { number: Number(slugged[1]), title: slugged[2].replaceAll('-', ' ').trim(), claims: [] };
}

/** A `shot('name')` still's name, from its `<flow>.<name>.png` file. */
const shotName = (entry: EvidenceEntry): string => ownName(entry).replace(/\.png$/, '');

/** Flow-written text inside bold: no tag, no emphasis or code span of its own, nothing a reader of
 * this section takes for a sha cell, and no live @mention (a zero-width space follows each @). */
export const inlineText = (text: string): string =>
  plain(text)
    .replace(/[\\`*_[\]~]/g, '\\$&')
    .replaceAll('@', '@\u200b');

const claimTags = (claims: readonly string[]): string =>
  claims.length ? ` · shows ${claims.map((id) => `\`${id}\``).join(', ')}` : '';

/** What a capture is: the video, a numbered step with its title and claims, or a named still. */
function captureLabel(entry: EvidenceEntry): string {
  if (entry.kind === 'video') return '**Video**';
  const step = stepOf(entry);
  if (!step) return `**Still · ${inlineText(shotName(entry))}**`;
  // An empty title would leave `**Step 1 · **`, which GitHub prints with its asterisks.
  const title = inlineText(step.title);
  return `**Step ${step.number}${title ? ` · ${title}` : ''}**${claimTags(step.claims)}`;
}

/** One capture's line; its sha cell is how a re-ship finds the URL on the next line. */
function captureLine(entry: EvidenceEntry): string {
  const size = `${Math.max(1, Math.round(entry.bytes / 1024))} KB`;
  return `${captureLabel(entry)} · sha \`${shortSha(entry)}\` · ${size}`;
}

/** The alt text names the flow and the capture, and holds no bracket gh's ref rewrite would trip on. */
function altText(entry: EvidenceEntry): string {
  if (entry.kind === 'video') return `${entry.flow} video`;
  const step = stepOf(entry);
  return step ? `${entry.flow} step ${step.number}` : `${entry.flow} ${shotName(entry)}`;
}

/** An uploaded video is a bare URL on its own line, the form gh writes and GitHub plays inline; an
 * image, or a file gh has yet to upload, is markdown image syntax gh can rewrite in place. */
const mediaLine = (entry: EvidenceEntry, ref: string): string =>
  entry.kind === 'video' && ATTACHMENT.test(ref) ? ref : `![${altText(entry)}](${ref})`;

/** The section; `refs` maps a short sha to its uploaded URL, or to the local path gh will upload. */
export function renderQaSection(
  plan: MediaPlan,
  refs: ReadonlyMap<string, string>,
  head?: string,
): string {
  const shown = plan.picks.filter((entry) => refs.has(shortSha(entry)));
  // Picks arrive flow by flow, so a flow's line opens the run of its captures.
  const media = shown.flatMap((entry, at) => [
    ...(at === 0 || shown[at - 1].flow !== entry.flow
      ? [flowLine(entry, plan.older?.get(entry.flow), head), '']
      : []),
    captureLine(entry),
    '',
    mediaLine(entry, refs.get(shortSha(entry)) ?? ''),
    '',
  ]);
  const still = (entry: EvidenceEntry) => {
    const step = stepOf(entry);
    return step?.claims.length
      ? [
          {
            sha: shortSha(entry),
            flow: entry.flow,
            step: step.number,
            title: step.title,
            claims: step.claims,
            older: plan.older?.get(entry.flow),
            head,
          },
        ]
      : [];
  };
  const tagged = [
    ...shown.flatMap(still),
    ...plan.left.flatMap(({ entry, reason }) =>
      still(entry).map((kept) => ({ ...kept, left: reason })),
    ),
  ];
  return [
    QA_BEGIN,
    ...details(qaSummary(shown, plan.older), [
      ...media,
      ...plan.notes.map((note) => `- ${note}`),
      ...(plan.notes.length ? [''] : []),
      "<sub>Recorded by `devkit machine run` on the agent's own machine: a captured run, not proof of causality.</sub>",
    ]),
    ...(tagged.length ? [commentLine(QA_DATA_OPEN, tagged)] : []),
    QA_END,
  ].join('\n');
}

/** Every claim-tagged still the PR body's QA section holds, with its URL once GitHub has one. */
export function taggedStills(body: string): TaggedStill[] {
  const urls = uploadedMedia(body);
  const tagged = readCommentJson(qaSectionOf(body), QA_DATA_OPEN, taggedSchema) ?? [];
  return tagged.map((still) => ({ ...still, url: urls.get(still.sha) ?? null }));
}

/** The section's collapsed line: what it attached, or that it attached nothing (its notes say why). */
function qaSummary(shown: EvidenceEntry[], older: MediaPlan['older']): string {
  if (!shown.length) return '⚠️ <b>QA capture</b> · nothing attached';
  const flows = new Set(shown.map((entry) => entry.flow));
  const past = [...flows].filter((flow) => older?.has(flow)).length;
  const before = past ? ` · ${past} not of the code this PR ships` : '';
  const videos = shown.filter((entry) => entry.kind === 'video').length;
  const kinds = [
    ...(videos ? [counted(videos, 'video')] : []),
    ...(shown.length > videos ? [counted(shown.length - videos, 'still')] : []),
  ].join(' + ');
  const claims = [...new Set(shown.flatMap((entry) => stepOf(entry)?.claims ?? []))].sort(
    (a, b) => Number(a.slice(1)) - Number(b.slice(1)),
  );
  const shows = claims.length ? ` · shows ${claims.join(', ')}` : '';
  return `🎬 <b>QA capture</b> · ${counted(flows.size, 'flow')} passed${before} · ${kinds}${shows}`;
}

export const qaSectionOf = (body: string): string | null => sectionOf('qa', body);

/** Every uploaded capture in `body`, by short sha: the line after a sha cell is its media line. */
export const uploadedMedia = (body: string): Map<string, string> => mediaUrls(qaSectionOf(body));

/** Every uploaded file a section lists, by short sha: the line after a sha cell is its media line. */
export function mediaUrls(section: string | null): Map<string, string> {
  const lines = (section ?? '').split('\n');
  const found = new Map<string, string>();
  lines.forEach((line, index) => {
    const sha = SHA_CELL.exec(line)?.[1];
    const media = lines.slice(index + 1).find((next) => next.trim() !== '');
    const url = media ? ATTACHMENT.exec(media)?.[0] : undefined;
    if (sha && url) found.set(sha, url);
  });
  return found;
}

export const withQaSection = (body: string, section: string): string =>
  withSection('qa', body, section);

// Renders: images the PR's own tests wrote into their run's artifacts directory, named for the
// claim they show (`C1-tile.png`), from red (the base, "before") and green (the head, "after").

export const RENDERS = 'renders';
/** A render's file name: its claim, a name of its own, and an image extension GitHub displays. */
export const RENDER_FILE = /^(C[1-9]\d{0,2})-[A-Za-z0-9._-]{1,80}\.(png|jpe?g|webp|gif)$/;
const RENDERS_DATA_OPEN = `<!-- devkit:evidence:${RENDERS}:data `;
/** One run's file; `left` says why it is not in the PR (too large, past the file limit, a failed
 * upload), so a claim never reads a file that was written as one that was not. */
const sideSchema = z.strictObject({
  sha: z.string().regex(/^[0-9a-f]{12}$/),
  bytes: z.number(),
  left: z.string().optional(),
});
const renderSchema = z.strictObject({
  name: z.string().regex(RENDER_FILE),
  claim: claimIdSchema,
  before: sideSchema.nullable(),
  after: sideSchema.nullable(),
  /** The PR head whose red/green run wrote it, so a later push can say it is from before. */
  head: z.string().optional(),
});
/** One claim render: its before (red) and after (green) files, either absent when a run wrote none. */
export type RenderPair = z.infer<typeof renderSchema>;
/** A render with each side's URL: null while its upload is still to come or failed. */
export type ShownRender = RenderPair & { beforeUrl: string | null; afterUrl: string | null };

const kb = (bytes: number): string => `${Math.max(1, Math.round(bytes / 1024))} KB`;

/** The section; `refs` maps a short sha to its uploaded URL, or to the local path gh will upload. */
export function renderRendersSection(
  pairs: readonly RenderPair[],
  refs: ReadonlyMap<string, string>,
  notes: readonly string[],
  texts: readonly TextRender[] = [],
  head?: string,
): string {
  // Each render and text records the head whose run wrote it.
  const stamp = <T,>(items: readonly T[]) =>
    head ? items.map((item) => ({ ...item, head })) : items;
  const sides = pairs.flatMap((pair) =>
    (['before', 'after'] as const).flatMap((side) => {
      const file = pair[side];
      const ref = file ? refs.get(file.sha) : undefined;
      // A side left out (not an image, too large) is never shown, even from a URL an older run left.
      if (!file || file.left || !ref) return [];
      const when = side === 'before' ? 'before, on the base' : 'after, on the head';
      return [
        `**${pair.name}** · ${when} · sha \`${file.sha}\` · ${kb(file.bytes)}`,
        '',
        `![${pair.name} ${side}](${ref})`,
        '',
      ];
    }),
  );
  const listed = texts.map((text) => `- \`${text.name}\` · ${textState(text)}`);
  const summary = `🖼️ <b>Renders</b> · ${counted(pairs.length + texts.length, 'claim render')} from the PR's own tests`;
  return [
    sectionBegin(RENDERS),
    ...details(summary, [
      ...sides,
      ...listed,
      ...(listed.length ? [''] : []),
      ...notes.map((note) => `- ${note}`),
      ...(notes.length ? [''] : []),
      "<sub>Written by the PR's own tests during ship's red (base) and green (head) runs: captured runs, not proof of causality.</sub>",
    ]),
    commentLine(RENDERS_DATA_OPEN, stamp(pairs)),
    ...(texts.length ? [commentLine(TEXTS_DATA_OPEN, stamp(texts))] : []),
    sectionEnd(RENDERS),
  ].join('\n');
}

const storedRenders = z.array(renderSchema);

/** The renders the PR body records, each side with its URL once GitHub has one. */
export function shownRenders(body: string): ShownRender[] {
  const section = sectionOf(RENDERS, body);
  const urls = mediaUrls(section);
  return (readCommentJson(section, RENDERS_DATA_OPEN, storedRenders) ?? []).map((pair) => ({
    ...pair,
    beforeUrl: pair.before ? (urls.get(pair.before.sha) ?? null) : null,
    afterUrl: pair.after ? (urls.get(pair.after.sha) ?? null) : null,
  }));
}

export const withRendersSection = (body: string, section: string): string =>
  withSection(RENDERS, body, section);

/** A file a test meant as a claim render that neither name pattern takes: named in the PR, unread. */
export const NEAR_RENDER = /^C[1-9]\d{0,2}-.*\.(png|jpe?g|webp|gif|txt|ya?ml)$/i;

// Text renders: a test may write text instead (an element's markup, its accessibility roles), named
// for its claim (`C2-close.txt`); its base and head versions are shown as a diff, with no upload.

export const TEXT_FILE = /^(C[1-9]\d{0,2})-[A-Za-z0-9._-]{1,80}\.(txt|ya?ml)$/;
/** The largest text diffed. */
export const TEXT_CAP = 256 * 1024;
const MAX_TEXTS = 8;
/** What every text render together may add to the PR body, escapes included. */
const MAX_TEXT_CHARS = 12_000;
const TEXTS_DATA_OPEN = `<!-- devkit:evidence:${RENDERS}:texts `;
const textSchema = z.strictObject({
  /** The PR head whose red/green run wrote it. */
  head: z.string().optional(),
  name: z.string().regex(TEXT_FILE),
  claim: claimIdSchema,
  before: z.boolean(),
  after: z.boolean(),
  /** Byte for byte, a byte-order mark included. */
  same: z.boolean(),
  /** Lines only on one side, counted before the diff is cut, or why none are (see TextChanges). */
  changes: z.union([z.number().int().nonnegative(), z.enum(['too-many', 'line-ends'])]),
  /** Unified lines: ' ' kept, '-' only on the base, '+' only on the head, ' …' for skipped lines. */
  diff: z.array(z.string()),
});
export type TextRender = z.infer<typeof textSchema>;

/** The base and head text of one claim render as a bounded unified diff (null: that run wrote none). */
export function textRender(
  name: string,
  claim: string,
  before: string | null,
  after: string | null,
): TextRender {
  const same = before !== null && after !== null && before === after;
  return {
    name,
    claim,
    before: before !== null,
    after: after !== null,
    same,
    ...textDiff(before, after),
  };
}

/** What a text render's two versions amount to, the one wording every place that shows it uses. */
export function textState(text: TextRender): string {
  if (text.same) return 'the same on the base and the head';
  if (!text.before) return 'only the head run wrote it';
  if (!text.after) return 'only the base run wrote it';
  if (text.changes === 'too-many') return 'too different to show line by line';
  if (text.changes === 'line-ends')
    return 'different only in line endings, a final newline or a byte-order mark';
  return `${text.changes} line${text.changes === 1 ? '' : 's'} removed or added`;
}

/** Keeps a byte-order mark, so two texts that differ only by one are never called the same. */
const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** One claim file's bytes from each run, and how many texts, and characters, are already shown. */
export interface TextSides {
  /** A run's file size in bytes, or null when that run wrote none; read before any file is. */
  size: (run: 'red' | 'green') => number | null;
  read: (run: 'red' | 'green') => Buffer;
  shown: number;
  used: number;
}

/** A text to show and the characters it adds, or why it is left out. */
export interface PlannedText {
  render: TextRender | null;
  size: number;
  why: string | null;
}

/** The text render of one claim file's base and head bytes, or why it is left out: past the texts'
 * limits, too large, or not UTF-8 (two different non-UTF-8 files would decode alike). */
export function planText(name: string, claim: string, sides: TextSides): PlannedText {
  const out = (why: string): PlannedText => ({ render: null, size: 0, why });
  // Both limits are checked from sizes alone, so a file past either is never read.
  if (sides.shown >= MAX_TEXTS) return out(`over ${MAX_TEXTS} texts`);
  const [red, green] = [sides.size('red'), sides.size('green')];
  if (Math.max(red ?? 0, green ?? 0) > TEXT_CAP) return out(`over ${TEXT_CAP / 1024} KB`);
  let text: [string | null, string | null];
  try {
    text = [
      red === null ? null : UTF8.decode(sides.read('red')),
      green === null ? null : UTF8.decode(sides.read('green')),
    ];
  } catch {
    return out('not UTF-8 text');
  }
  const render = textRender(name, claim, ...text);
  // Sized as written: stamped with the head that wrote it, a sha-256 head at its longest.
  const size = commentLine(TEXTS_DATA_OPEN, [{ ...render, head: '0'.repeat(64) }]).length;
  return sides.used + size > MAX_TEXT_CHARS
    ? out(`over the ${MAX_TEXT_CHARS} characters texts may add to the PR body`)
    : { render, size, why: null };
}

const storedTexts = z.array(textSchema);

/** The text renders the PR body records. */
export const shownTexts = (body: string): TextRender[] =>
  readCommentJson(sectionOf(RENDERS, body), TEXTS_DATA_OPEN, storedTexts) ?? [];
