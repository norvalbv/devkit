// The pre-gate check of a PR body's claims: the template's rules, and that every claim saying it is
// Shown: has a passing QA capture tagged with it. How old that capture is, the PR says.
import { type EvidenceEntry, evidenceDir, readManifest } from '../../../machine/manifest.mts';
import { errorMessage } from '../../review/shared/common.mts';
import { withoutClaimRegions } from '../block.mts';
import { claimProblems, hasLine, parseClaims } from '../claims.mts';
import { readClaimsConfig } from '../config.mts';

/** Each Shown: claim no passing capture is tagged with. */
export function shownProblems(body: string, root: string): string[] {
  const shown = parseClaims(withoutClaimRegions(body)).filter((claim) => hasLine(claim, 'Shown'));
  if (!shown.length) return [];
  let entries: EvidenceEntry[];
  try {
    entries = readManifest(evidenceDir(root));
  } catch (error) {
    return [
      `the QA capture manifest cannot be read (${errorMessage(error)}): run \`devkit machine clear\`, then re-run the flows`,
    ];
  }
  const tagged = new Set(
    entries.flatMap((entry) => (entry.passed ? (entry.step?.claims ?? []) : [])),
  );
  return shown
    .filter((claim) => !tagged.has(claim.id))
    .map(
      ({ id }) =>
        `${id} says Shown: but no passing QA capture is tagged ${id}: add \`claim: '${id}'\` to the step() that shows it and run \`devkit machine run <flow>\`, or say Not checked: instead`,
    );
}

/** The body's claims checked before anything is recorded or gated: prints why and returns 1 when
 * they need fixing, else 0. */
export function claimsCheck(body: string, cwd: string): number {
  const config = readClaimsConfig(cwd);
  if (config.problem) console.error(`ship: claims are not required, since ${config.problem}`);
  const problems = [...claimProblems(body, config.require), ...shownProblems(body, cwd)];
  if (!problems.length) return 0;
  console.error(
    [
      'ship: the PR body states its changes as claims, and some need fixing first:',
      ...problems.map((problem) => `  - ${problem}`),
      'Nothing was committed, pushed or recorded: fix the body and re-run the same command. The',
      'claims template is in the using-devkit skill.',
    ].join('\n'),
  );
  return 1;
}
