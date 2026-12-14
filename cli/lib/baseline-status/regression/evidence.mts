import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { stripVTControlCharacters } from 'node:util';

// Schema 1 described the superseded custom-reporter proof payload on the original PR branch.
// Schema 2 overclaimed caller preservation beyond the two samples the portable command observes.
// Schema 3 counted a red file that failed to load as red evidence.
// Schema 4 kept failures only, so a passing test could not be named per PR claim.
export const REGRESSION_EVIDENCE_SCHEMA = 5;
export const SKIPPED_ON_GREEN = 'every red-failing test was skipped on green';

export interface RegressionTestCounts {
  total: number;
  passed: number;
  failed: number;
  skipped: number;
  todo: number;
}

export interface RegressionFailureSummary {
  fullName: string;
  message: string;
  /** A failed test's describe titles then its own title, when the report gave them. */
  path?: string[];
}

/** One test as a run reported it: its repository-relative file, its full name, and its outcome
 * (skips and todos read skipped); a failure carries its first message. */
export interface RegressionTestResult {
  file: string;
  /** The report's full name with checkout roots scrubbed: the identity red and green match on. */
  fullName: string;
  /** That name bounded and scrubbed for display; two tests may share it. */
  name: string;
  /** Describe titles then the test's own title, when the report gave them. */
  path?: string[];
  status: 'passed' | 'failed' | 'skipped';
  message?: string;
}

/** One test's outcome keyed by checkout-relative file and full name; skips and todos read skipped. */
export type RegressionTestOutcomes = Map<string, 'passed' | 'failed' | 'skipped'>;

// A repeated name keeps its worst outcome, so a later pass never hides an earlier failure.
const OUTCOME_RANK = { passed: 0, skipped: 1, failed: 2 } as const;

export interface RegressionReportSummary {
  success: boolean;
  counts: RegressionTestCounts;
  failures: RegressionFailureSummary[];
  fileErrors: RegressionFailureSummary[];
  tests: RegressionTestOutcomes;
  /** Every test the report ran, up to MAX_TEST_RESULTS, in report order. */
  results: RegressionTestResult[];
  resultsOmitted: number;
}

export interface RegressionOperandEvidence {
  requestedRef: string;
  sha: string;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  spawnError: boolean;
  stdoutFile: string;
  stderrFile: string;
  commandResultFile: string;
  stdoutSha256: string;
  stderrSha256: string;
  commandResultSha256: string;
  reportFile: string | null;
  reportSha256: string | null;
  reportError: string | null;
  testCounts: RegressionTestCounts | null;
  failures: RegressionFailureSummary[];
  fileErrors: RegressionFailureSummary[];
  /** Each test's own outcome, so a PR claim can name the tests that show it (schema 5). */
  results: RegressionTestResult[];
  resultsOmitted: number;
}

export interface RegressionEvidence {
  schema: typeof REGRESSION_EVIDENCE_SCHEMA;
  status: 'captured' | 'inconclusive';
  createdAt: string;
  reason: string;
  command: {
    argv: string[];
    callerPrefix: string;
    vitestReport: string | null;
  };
  red: RegressionOperandEvidence;
  green: RegressionOperandEvidence;
  dependency: { source: string | null; mutableStoreException: boolean };
  cleanup: { redCloneRemoved: boolean; greenCloneRemoved: boolean };
  callerBoundarySamples: { beforeSha256: string; afterSha256: string; matched: boolean };
}

type JsonValue = null | boolean | number | string | JsonValue[] | JsonRecord;

interface JsonRecord {
  [key: string]: JsonValue;
}

type NonFailureVitestStatus = 'passed' | 'todo' | 'skipped' | 'pending' | 'disabled';

interface ParsedVitestAssertion {
  status: NonFailureVitestStatus | 'failed';
  fullName: string;
  failureMessages: string[];
  path?: string[];
}

interface ParsedVitestFile {
  name: string;
  status: string;
  message: string;
  assertionResults: ParsedVitestAssertion[];
}

interface ParsedVitestReport {
  success: boolean;
  counts: RegressionTestCounts;
  testResults: ParsedVitestFile[];
}

/** The most failures, and the most file errors, a report summary keeps per run. */
export const MAX_FAILURES = 10;
/** The most tests a run's summary names, the rest counted: well above a PR's own test files, so the
 * PR body's smaller, claim-first selection is what decides which tests a claim can name. */
export const MAX_TEST_RESULTS = 2000;
const MAX_FAILURE_CHARS = 600;
const MAX_FAILURE_NAME_CHARS = 240;
/** A V8 stack frame: a line opening `at` that ends in its `:line:column` location. */
const STACK_FRAME = /^\s*at .*:\d+:\d+\)?$/m;

/** The error text before its stack trace, so the frames never spend the message's length budget. */
const withoutStack = (text: string): string =>
  text.slice(0, STACK_FRAME.exec(text)?.index).trim() || text;

function parseJson(raw: string): JsonValue {
  return JSON.parse(raw);
}

function isJsonRecord(value: JsonValue | undefined): value is JsonRecord {
  return Object.prototype.toString.call(value) === '[object Object]';
}

function isJsonString(value: JsonValue | undefined): value is string {
  return Object.prototype.toString.call(value) === '[object String]';
}

function isJsonNumber(value: JsonValue | undefined): value is number {
  return Object.prototype.toString.call(value) === '[object Number]';
}

function integer(value: JsonValue | undefined, field: string): number {
  if (!isJsonNumber(value) || !Number.isInteger(value) || value < 0) {
    throw new Error(`Vitest report ${field} is not a non-negative integer`);
  }
  return value;
}

function parseVitestAssertion(value: JsonValue): ParsedVitestAssertion {
  if (!isJsonRecord(value)) {
    throw new Error('Vitest report contains an unknown assertion status');
  }
  const status = value.status;
  if (
    status !== 'passed' &&
    status !== 'failed' &&
    status !== 'todo' &&
    status !== 'skipped' &&
    status !== 'pending' &&
    status !== 'disabled'
  ) {
    throw new Error('Vitest report contains an unknown assertion status');
  }
  if (
    !isJsonString(value.fullName) ||
    !Array.isArray(value.failureMessages) ||
    !value.failureMessages.every(isJsonString)
  ) {
    throw new Error('Vitest report contains a malformed assertion');
  }
  const { ancestorTitles, title } = value;
  const titled = Array.isArray(ancestorTitles) && ancestorTitles.every(isJsonString);
  const path = titled && isJsonString(title) ? [...ancestorTitles, title] : undefined;
  return { status, fullName: value.fullName, failureMessages: value.failureMessages, path };
}

function parseVitestFile(value: JsonValue): ParsedVitestFile {
  if (!isJsonRecord(value) || !Array.isArray(value.assertionResults)) {
    throw new Error('Vitest report assertionResults is not an array');
  }
  const message = value.message ?? '';
  if (!isJsonString(value.name) || !isJsonString(value.status) || !isJsonString(message)) {
    throw new Error('Vitest report contains a malformed test file result');
  }
  return {
    name: value.name,
    status: value.status,
    message,
    assertionResults: value.assertionResults.map(parseVitestAssertion),
  };
}

function parseVitestReport(json: string): ParsedVitestReport {
  const value = parseJson(json);
  if (
    !isJsonRecord(value) ||
    (value.success !== true && value.success !== false) ||
    !Array.isArray(value.testResults)
  ) {
    throw new Error('report is not a complete Vitest JSON result');
  }
  return {
    success: value.success,
    counts: {
      total: integer(value.numTotalTests, 'numTotalTests'),
      passed: integer(value.numPassedTests, 'numPassedTests'),
      failed: integer(value.numFailedTests, 'numFailedTests'),
      skipped: integer(value.numPendingTests, 'numPendingTests'),
      todo: integer(value.numTodoTests, 'numTodoTests'),
    },
    testResults: value.testResults.map(parseVitestFile),
  };
}

function scrubRoots(value: string, checkoutRoot?: string, dependencySource?: string | null) {
  let scrubbed = stripVTControlCharacters(value);
  for (const [root, replacement] of [
    [checkoutRoot, '<checkout>'],
    [dependencySource, '<dependency-store>'],
  ] as const) {
    if (!root) continue;
    for (const spelling of new Set([root, root.replaceAll('\\', '/'), pathToFileURL(root).href])) {
      scrubbed = scrubbed.split(spelling).join(replacement);
    }
  }
  return scrubbed;
}

/** `value` on one line: ANSI stripped, checkout roots scrubbed, clipped to `limit` characters. */
export function boundedText(
  value: string,
  limit: number,
  checkoutRoot?: string,
  dependencySource?: string | null,
): string {
  const normalized = scrubRoots(value, checkoutRoot, dependencySource).replace(/\s+/g, ' ').trim();
  return normalized.length > limit ? `${normalized.slice(0, limit - 1)}…` : normalized;
}

/** A report names files absolutely; inside a clone they read `<checkout>/<repository path>`. */
const CHECKOUT_PREFIX = /^<checkout>\//;

/** One assertion as a result: names and message bounded like a failure summary's. */
function testResult(
  file: string,
  fullName: string,
  assertion: ParsedVitestAssertion,
  status: RegressionTestResult['status'],
  bound: (text: string, limit: number) => string,
): RegressionTestResult {
  const result: RegressionTestResult = {
    file,
    fullName,
    name: bound(assertion.fullName, MAX_FAILURE_NAME_CHARS) || '(unnamed test)',
    status,
  };
  if (assertion.path)
    result.path = assertion.path.map((title) => bound(title, MAX_FAILURE_NAME_CHARS));
  const raw = assertion.failureMessages[0];
  if (status === 'failed')
    result.message = bound(
      raw === undefined ? '(no failure message)' : withoutStack(raw),
      MAX_FAILURE_CHARS,
    );
  return result;
}

/** A file that failed with no failed assertion: it did not load, or a hook threw before any test. */
function fileError(file: ParsedVitestFile, root: string, dependencySource: string | null) {
  if (file.status !== 'failed' || file.assertionResults.some((a) => a.status === 'failed')) {
    return null;
  }
  return {
    fullName: boundedText(file.name, MAX_FAILURE_NAME_CHARS, root, dependencySource),
    message: boundedText(
      withoutStack(file.message) || '(no message)',
      MAX_FAILURE_CHARS,
      root,
      dependencySource,
    ),
  };
}

/** Parse Vitest's built-in JSON reporter, used only as an optional reviewer-facing adapter. */
export function parseVitestRegressionReport(
  json: string,
  checkoutRoot: string,
  dependencySource: string | null = null,
): RegressionReportSummary {
  const report = parseVitestReport(json);
  const { counts } = report;
  if (counts.passed + counts.failed + counts.skipped + counts.todo !== counts.total) {
    throw new Error('Vitest report test counts do not add up');
  }

  const failures: RegressionFailureSummary[] = [];
  const fileErrors: RegressionFailureSummary[] = [];
  const tests: RegressionTestOutcomes = new Map();
  const results: RegressionTestResult[] = [];
  const resultAt = new Map<string, number>();
  const assertionCounts: RegressionTestCounts = {
    total: 0,
    passed: 0,
    failed: 0,
    skipped: 0,
    todo: 0,
  };
  for (const file of report.testResults) {
    const error = fileError(file, checkoutRoot, dependencySource);
    if (error) fileErrors.push(error);
    const fileKey = scrubRoots(file.name, checkoutRoot);
    const relative = fileKey.replace(CHECKOUT_PREFIX, '');
    for (const assertion of file.assertionResults) {
      const { status } = assertion;
      const outcome = status === 'passed' || status === 'failed' ? status : 'skipped';
      const key = `${fileKey}\0${assertion.fullName}`;
      const prior = tests.get(key);
      if (!prior || OUTCOME_RANK[outcome] > OUTCOME_RANK[prior]) tests.set(key, outcome);
      // Roots scrubbed, so red's and green's clones give one test one identity; never clipped.
      const fullName = scrubRoots(assertion.fullName, checkoutRoot, dependencySource);
      const result = testResult(relative, fullName, assertion, outcome, (text, limit) =>
        boundedText(text, limit, checkoutRoot, dependencySource),
      );
      // A repeated name keeps its worst outcome here too, as `tests` does.
      const at = resultAt.get(key);
      if (at === undefined) resultAt.set(key, results.push(result) - 1);
      else if (OUTCOME_RANK[outcome] > OUTCOME_RANK[results[at].status]) results[at] = result;
      assertionCounts.total += 1;
      if (assertion.status === 'passed') assertionCounts.passed += 1;
      else if (assertion.status === 'failed') assertionCounts.failed += 1;
      else if (assertion.status === 'todo') assertionCounts.todo += 1;
      else assertionCounts.skipped += 1;
      if (assertion.status !== 'failed') continue;
      const raw = assertion.failureMessages[0];
      failures.push({
        fullName:
          boundedText(assertion.fullName, MAX_FAILURE_NAME_CHARS, checkoutRoot, dependencySource) ||
          '(unnamed test)',
        message: boundedText(
          raw === undefined ? '(no failure message)' : withoutStack(raw),
          MAX_FAILURE_CHARS,
          checkoutRoot,
          dependencySource,
        ),
        path: assertion.path?.map((title) =>
          boundedText(title, MAX_FAILURE_NAME_CHARS, checkoutRoot, dependencySource),
        ),
      });
    }
  }
  if (
    assertionCounts.total !== counts.total ||
    assertionCounts.passed !== counts.passed ||
    assertionCounts.failed !== counts.failed ||
    assertionCounts.skipped !== counts.skipped ||
    assertionCounts.todo !== counts.todo
  ) {
    throw new Error('Vitest report aggregate counts do not match assertion results');
  }
  if (report.success && counts.failed > 0) {
    throw new Error('Vitest report success is true despite failed assertion results');
  }
  return {
    success: report.success,
    counts,
    failures: failures.slice(0, MAX_FAILURES),
    fileErrors: fileErrors.slice(0, MAX_FAILURES),
    tests,
    results: results.slice(0, MAX_TEST_RESULTS),
    resultsOmitted: Math.max(0, results.length - MAX_TEST_RESULTS),
  };
}

export interface RegressionConclusion {
  status: RegressionEvidence['status'];
  reason: string;
}

/** With a report, only an assertion that failed on red and passed on green is red evidence. */
function concludeFromTests(
  red: RegressionOperandEvidence,
  tests: { red: RegressionTestOutcomes; green: RegressionTestOutcomes },
): RegressionConclusion {
  const failing = [...tests.red].filter(([, outcome]) => outcome === 'failed').map(([id]) => id);
  if (failing.length === 0) {
    const reason = red.fileErrors.length
      ? 'red failed only at file level (a load, collection or hook error), never in an assertion'
      : 'red exited nonzero without a failed assertion';
    return { status: 'inconclusive', reason };
  }
  const fixed = failing.filter((id) => tests.green.get(id) === 'passed').length;
  if (fixed > 0) {
    return {
      status: 'captured',
      reason: `${fixed} of ${failing.length} red-failing tests passed on green`,
    };
  }
  if (failing.every((id) => tests.green.get(id) === 'skipped')) {
    return { status: 'inconclusive', reason: SKIPPED_ON_GREEN };
  }
  return { status: 'inconclusive', reason: 'no red-failing test passed on green' };
}

export function concludeRegression(
  red: RegressionOperandEvidence,
  green: RegressionOperandEvidence,
  tests: { red: RegressionTestOutcomes; green: RegressionTestOutcomes } | null,
  callerSamplesMatched: boolean,
  cleanup: RegressionEvidence['cleanup'],
): RegressionConclusion {
  if (!callerSamplesMatched) {
    return { status: 'inconclusive', reason: 'caller boundary fingerprints differ' };
  }
  if (!cleanup.redCloneRemoved || !cleanup.greenCloneRemoved) {
    return { status: 'inconclusive', reason: 'a disposable clone could not be removed' };
  }
  if (red.signal || green.signal) {
    return { status: 'inconclusive', reason: 'a test command ended from a signal' };
  }
  if (red.spawnError || green.spawnError) {
    return { status: 'inconclusive', reason: 'a test command could not be started' };
  }
  if (red.reportError || green.reportError) {
    return { status: 'inconclusive', reason: 'a requested structured report was unavailable' };
  }
  if (red.exitCode === null || red.exitCode === 0 || green.exitCode !== 0) {
    return {
      status: 'inconclusive',
      reason: `expected red nonzero and green zero; got ${String(red.exitCode)}/${String(green.exitCode)}`,
    };
  }
  if (tests) return concludeFromTests(red, tests);
  return {
    status: 'captured',
    reason: `the same argv exited ${red.exitCode} on red and 0 on green`,
  };
}

export function sha256(value: Uint8Array | string): string {
  return createHash('sha256').update(value).digest('hex');
}
