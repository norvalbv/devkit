// The markdown a regression capture is read in: evidence.md beside its evidence.json, and the code
// spans and fenced JSON the PR-body evidence block reuses.
import { stripVTControlCharacters } from 'node:util';
import type {
  RegressionEvidence,
  RegressionFailureSummary,
  RegressionOperandEvidence,
  RegressionTestCounts,
} from './evidence.mts';

function renderCounts(counts: RegressionTestCounts | null): string {
  if (!counts) return 'not supplied';
  return `${counts.total} total; ${counts.passed} passed; ${counts.failed} failed; ${counts.skipped} skipped; ${counts.todo} todo`;
}

function renderExit(operand: RegressionOperandEvidence): string {
  return operand.signal ? `signal ${operand.signal}` : String(operand.exitCode);
}

/** A code span for any text: the fence outruns every backtick run; padding guards edges and ''. */
export function codeSpan(text: string): string {
  const longest = Math.max(0, ...(text.match(/`+/g)?.map((run) => run.length) ?? []));
  const fence = '`'.repeat(longest + 1);
  const pad = text === '' || /^`|`$/.test(text) ? ' ' : '';
  return `${fence}${pad}${text}${pad}${fence}`;
}

const SPELLED = new Map([
  ['\\', '\\\\'],
  ['\n', '\\n'],
  ['\r', '\\r'],
  ['\t', '\\t'],
]);

/** A character as an escape that reads back as exactly it: `\uXXXX`, or `\u{X…}` past U+FFFF. */
export function escapeUnsafe(char: string): string {
  const point = char.codePointAt(0) ?? 0;
  return point > 0xffff
    ? `\\u{${point.toString(16)}}`
    : `\\u${point.toString(16).padStart(4, '0')}`;
}

/** A file path as one code span that prints as itself: every control, format (a bidi override, a
 * zero-width space) and line or paragraph separator spelled out, a backslash doubled so no name
 * reads as an escape, and a comment opener broken. */
export function pathSpan(path: string): string {
  const spelled = path.replace(
    /[\\\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu,
    (char) => SPELLED.get(char) ?? escapeUnsafe(char),
  );
  return codeSpan(spelled.replaceAll('<!--', '<\u200b!--'));
}

export const inlineJson = (value: string): string =>
  codeSpan(JSON.stringify(stripVTControlCharacters(value)));

export function fencedJson(value: readonly string[]): string {
  const json = JSON.stringify(value, null, 2);
  const longest = Math.max(0, ...(json.match(/~+/g)?.map((run) => run.length) ?? []));
  const fence = '~'.repeat(Math.max(3, longest + 1));
  return `${fence}json\n${json}\n${fence}`;
}

function renderFailures(failures: RegressionFailureSummary[], none: string): string {
  if (failures.length === 0) return `- ${none}`;
  return failures
    .map((item) => `- ${inlineJson(item.fullName)} — ${inlineJson(item.message)}`)
    .join('\n');
}

function renderReport(operand: RegressionOperandEvidence, requestedPath: string | null): string {
  if (!requestedPath) return 'not requested';
  if (operand.reportError) return `warning: ${inlineJson(operand.reportError)}`;
  return operand.reportFile && operand.reportSha256
    ? `${inlineJson(operand.reportFile)} (SHA-256 \`${operand.reportSha256}\`)`
    : 'warning: requested report has no retained artifact';
}

/** PR-ready view. The JSON and retained logs remain the complete local evidence. */
export function renderRegressionEvidence(evidence: RegressionEvidence): string {
  const icon = evidence.status === 'captured' ? '✅' : '❌';
  return `# Regression evidence

${icon} **${evidence.status.toUpperCase()}** — ${evidence.reason}

## Exact experiment

- Red: \`${evidence.red.sha}\` (requested ${inlineJson(evidence.red.requestedRef)})
- Green: \`${evidence.green.sha}\` (requested ${inlineJson(evidence.green.requestedRef)})
- Working directory within each clone: ${inlineJson(evidence.command.callerPrefix || '.')}
- Caller source/Git boundary fingerprints matched: ${evidence.callerBoundarySamples.matched ? 'yes' : 'no'}

Command argv (JSON):

${fencedJson(evidence.command.argv)}

## Results

| Operand | Exit | Test counts | stdout SHA-256 | stderr SHA-256 | command-result SHA-256 |
| --- | ---: | --- | --- | --- | --- |
| Red | ${renderExit(evidence.red)} | ${renderCounts(evidence.red.testCounts)} | \`${evidence.red.stdoutSha256}\` | \`${evidence.red.stderrSha256}\` | \`${evidence.red.commandResultSha256}\` |
| Green | ${renderExit(evidence.green)} | ${renderCounts(evidence.green.testCounts)} | \`${evidence.green.stdoutSha256}\` | \`${evidence.green.stderrSha256}\` | \`${evidence.green.commandResultSha256}\` |

## Optional structured report

- Requested path: ${evidence.command.vitestReport ? inlineJson(evidence.command.vitestReport) : 'not requested'}
- Red: ${renderReport(evidence.red, evidence.command.vitestReport)}
- Green: ${renderReport(evidence.green, evidence.command.vitestReport)}

## Structured red failures

${renderFailures(evidence.red.failures, 'No structured red failure details supplied.')}

Red file-level errors (not counted as red evidence):

${renderFailures(evidence.red.fileErrors, 'None.')}

This is attributable execution evidence for the selected command, not automatic proof of causality
or whole-suite health. Review the red failure against the ticket before publishing this Markdown.
The complete stdout, stderr, optional Vitest reports, and authoritative JSON are retained beside it.
${evidence.dependency.mutableStoreException ? 'A caller dependency store was shared and is outside the caller-byte immutability claim; its exact local path is retained only in evidence.json.' : evidence.dependency.source ? 'The caller dependency store was copied independently into each operand; caller dependency bytes were not linked.' : 'No caller dependency store was linked.'}
`;
}
