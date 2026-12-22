import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { type EvidenceEntry, evidenceDir, workingTree } from '../../../machine/manifest.mts';
import { shownProblems } from './check.mts';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const BODY = '### C1 · The bar shows a tile\nShown: QA step 2\n';

/** A repository with one page, committed, and the tree of its working copy at that point. */
function repo() {
  const root = mkdtempSync(join(tmpdir(), 'claims-shown-'));
  roots.push(root);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root });
  git('init', '-q', '-b', 'main');
  mkdirSync(join(root, 'src'));
  writeFileSync(join(root, 'src', 'page.tsx'), 'export const Page = () => "circle";\n');
  writeFileSync(join(root, 'README.md'), 'docs\n');
  git('add', '.');
  git(
    '-c',
    'core.hooksPath=/dev/null',
    '-c',
    'user.name=t',
    '-c',
    'user.email=t@t',
    'commit',
    '-qm',
    'base',
  );
  return { root, tree: workingTree(root) ?? '' };
}

/** A capture's still for `claims`, recorded when the working tree was `tree`. */
function captured(root: string, tree: string, claims: string[], passed = true): void {
  const dir = evidenceDir(root);
  mkdirSync(dir, { recursive: true });
  const entry: EvidenceEntry = {
    file: 'logo.step2-choose.png',
    kind: 'screenshot',
    flow: 'logo',
    passed,
    sourceHead: 'a'.repeat(40),
    dirty: true,
    tree,
    sha256: 'b'.repeat(64),
    bytes: 10,
    capturedAt: '2026-12-14T00:00:00.000Z',
    step: { number: 2, title: 'Choose the tile', claims },
  };
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ entries: [entry] }));
}

describe('shownProblems', () => {
  it('passes a claim whose tagged capture passed, even one older than the code', () => {
    const { root, tree } = repo();
    captured(root, tree, ['C1']);
    expect(shownProblems(BODY, root)).toEqual([]);
    writeFileSync(join(root, 'src', 'page.tsx'), 'export const Page = () => "tile";\n');
    expect(shownProblems(BODY, root)).toEqual([]);
  });

  it('says how to tag a capture when none is tagged with the claim', () => {
    const { root, tree } = repo();
    captured(root, tree, ['C2']);
    expect(shownProblems(BODY, root)[0]).toBe(
      "C1 says Shown: but no passing QA capture is tagged C1: add `claim: 'C1'` to the step() that shows it and run `devkit machine run <flow>`, or say Not checked: instead",
    );
  });

  it('refuses a claim whose only tagged capture failed', () => {
    const { root, tree } = repo();
    captured(root, tree, ['C1'], false);
    expect(shownProblems(BODY, root)[0]).toMatch(/^C1 says Shown: but no passing QA capture/);
  });

  it('leaves a claim with no Shown: line alone', () => {
    const { root } = repo();
    expect(shownProblems('### C1 · The bar shows a tile\nNot checked: by hand\n', root)).toEqual(
      [],
    );
  });
});
