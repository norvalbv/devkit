// The diff a claim's text render shows: its base and head versions line by line, bounded, a long
// changed line cut around where it differs from the line it replaced, so a change past a cut shows.
import { diffLines } from 'diff';

/** The most diff lines shown, and the most characters of one, its mark and cut marks included. */
const MAX_DIFF_LINES = 40;
const MAX_LINE_CHARS = 160;
/** How many characters a cut keeps ahead of the first one that differs. */
const LEAD = 40;
const CONTEXT = 2;
/** Past this many line edits the diff is not drawn: two very different texts would take long. */
const MAX_EDITS = 2000;

/** Lines only on one side, or why none are counted: too many edits to diff, or the texts differ only
 * in line endings, a final newline or a byte-order mark. */
export type TextChanges = number | 'too-many' | 'line-ends';

export interface TextDiff {
  changes: TextChanges;
  /** Unified lines: ' ' kept, '-' only on the base, '+' only on the head, ' …' for skipped lines. */
  diff: string[];
}

/** A text as its lines alone: LF endings, no byte-order mark, and a final newline, so a line appended
 * to a text without one reads as one added line. */
function lf(text: string | null): string {
  const lines = (text ?? '').replace(/^﻿/, '').replace(/\r\n?/g, '\n');
  return lines && !lines.endsWith('\n') ? `${lines}\n` : lines;
}

const split = (value: string): string[] => value.replace(/\n$/, '').split('\n');

/** Where `line` first differs from `other`, in code points. */
function firstDiff(line: string[], other: string[]): number {
  let at = 0;
  while (at < line.length && line[at] === other[at]) at++;
  return at;
}

/** A line as the PR may hold it: no control character or devkit marker (either would end its block). */
const safeLine = (line: string): string =>
  line.replace(/(?!\t)\p{Cc}/gu, '?').replaceAll('<!-- devkit:', '<!-- devkit\u200b:');

/** One diff line cut by code point around where it first differs from `pair`, a mark at each cut;
 * both are compared made safe, so neither a replaced character nor a marker reads as the change. */
function diffLine(mark: string, line: string, pair: string | null): string {
  const safe = safeLine(line);
  const points = Array.from(safe);
  if (points.length < MAX_LINE_CHARS) return `${mark}${safe}`;
  // The line's start, its end, or a window between, each exactly MAX_LINE_CHARS with its marks.
  const one = MAX_LINE_CHARS - 2;
  const from = pair === null ? 0 : firstDiff(points, Array.from(safeLine(pair)));
  if (from <= LEAD) return `${mark}${points.slice(0, one).join('')}…`;
  if (points.length - (from - LEAD) <= one) return `${mark}…${points.slice(-one).join('')}`;
  return `${mark}…${points.slice(from - LEAD, from - LEAD + one - 1).join('')}…`;
}

/** The base and head text as a bounded unified diff; null is a run that wrote none. */
export function textDiff(before: string | null, after: string | null): TextDiff {
  const parts = diffLines(lf(before), lf(after), { maxEditLength: MAX_EDITS });
  // No diff lines for either case below: the render's state says why (textState, media.mts).
  if (!parts) return { changes: 'too-many', diff: [] };
  const lines = parts.flatMap((part, at) => {
    const mark = part.added ? '+' : part.removed ? '-' : ' ';
    // jsdiff gives a replaced run as its removed lines, then its added ones: pair them line by line.
    const other =
      part.removed && parts[at + 1]?.added
        ? parts[at + 1]
        : part.added && parts[at - 1]?.removed
          ? parts[at - 1]
          : null;
    const pairs = other ? split(other.value) : [];
    return split(part.value).map((line, n) =>
      diffLine(mark, line, mark === ' ' ? null : (pairs[n] ?? null)),
    );
  });
  const changed = lines.map((line, at) => (line.startsWith(' ') ? -1 : at)).filter((at) => at >= 0);
  if (!changed.length && before !== null && after !== null && before !== after)
    return { changes: 'line-ends', diff: [] };
  // Each line within CONTEXT of a change, marked in one pass over the changes.
  const close = new Array<boolean>(lines.length).fill(false);
  for (const at of changed)
    for (
      let line = Math.max(0, at - CONTEXT);
      line <= Math.min(lines.length - 1, at + CONTEXT);
      line++
    )
      close[line] = true;
  const near = (at: number) => close[at] === true;
  // A run of unchanged lines away from any change is one skip mark (null until written as ` …`), at
  // the start as anywhere else, so a text line that reads `…` is never taken for one.
  const kept = changed.length
    ? lines.flatMap((line, at) => (near(at) ? [line] : at === 0 || near(at - 1) ? [null] : []))
    : [];
  const hidden = kept.slice(MAX_DIFF_LINES).filter((line) => line !== null).length;
  const marked = (part: (string | null)[]) => part.map((line) => line ?? ' …');
  const shown = hidden
    ? [...marked(kept.slice(0, MAX_DIFF_LINES)), ` … ${hidden} more line${hidden === 1 ? '' : 's'}`]
    : marked(kept);
  return { changes: changed.length, diff: shown };
}
