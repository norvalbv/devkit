import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { type EvidenceEntry, evidenceDir, workingTree } from '../../../machine/manifest.mts';
import { pathList } from '../publish-media.mts';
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

/** A passing capture's still for `claims`, recorded when the working tree was `tree`. */
function captured(root: string, tree: string | null, claims: string[]): void {
  const dir = evidenceDir(root);
  mkdirSync(dir, { recursive: true });
  const entry: EvidenceEntry = {
    file: 'logo.step2-choose.png',
    kind: 'screenshot',
    flow: 'logo',
    passed: true,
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

/** Ship's reconcile manifest, as a --pr ship to `feat` records it: `path` sent holding `text`. */
function shippedEarlier(root: string, path: string, text: string): void {
  const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: root, input: text });
  mkdirSync(join(root, '.devkit'), { recursive: true });
  const paths = [{ path, blobSha: blob.toString().trim(), op: 'add' }];
  const feat = { repo: 'o/r', baseRef: 'main', paths };
  const manifest = { version: 1, branches: { feat } };
  writeFileSync(join(root, '.devkit', 'reconcile-manifest.json'), JSON.stringify(manifest));
}

describe('shownProblems', () => {
  it('passes a Shown: claim whose tagged capture ran exactly what this ship sends', () => {
    const { root, tree } = repo();
    captured(root, tree, ['C1']);
    expect(shownProblems(BODY, root, ['src/page.tsx'])).toEqual([]);
  });

  it('refuses a capture recorded before the code it shows changed, naming where', () => {
    const { root, tree } = repo();
    captured(root, tree, ['C1']);
    writeFileSync(join(root, 'src', 'page.tsx'), 'export const Page = () => "tile";\n');
    expect(shownProblems(BODY, root, ['src/page.tsx'])).toEqual([
      "C1's QA capture (logo) ran code that differs from what this ship sends at `src/page.tsx`: re-run `devkit machine run` for it after your last edit",
    ]);
  });

  it('holds every briefed path to the capture, not only the ones that look like UI', () => {
    const { root, tree } = repo();
    captured(root, tree, ['C1']);
    writeFileSync(join(root, 'README.md'), 'docs, edited\n');
    expect(shownProblems(BODY, root, ['src/page.tsx'])).toEqual([]);
    expect(shownProblems(BODY, root, ['src/page.tsx', 'README.md'])[0]).toMatch(
      / at `README\.md`:/,
    );
  });

  it('says how to tag a capture when none is tagged with the claim', () => {
    const { root, tree } = repo();
    captured(root, tree, ['C2']);
    expect(shownProblems(BODY, root, ['src/page.tsx'])[0]).toBe(
      "C1 says Shown: but no passing QA capture is tagged C1: add `claim: 'C1'` to the step() that shows it and run `devkit machine run <flow>`, or say Not checked: instead",
    );
  });

  it('says a capture with no recorded tree cannot be matched, rather than that it differs', () => {
    const { root } = repo();
    captured(root, null, ['C1']);
    expect(shownProblems(BODY, root, ['src/page.tsx'])).toEqual([
      "C1's QA capture (logo) recorded no tree of the code it ran, so it cannot be matched to this ship: re-run `devkit machine run` for it",
    ]);
  });

  it('tells a capture whose tree this repository cannot read from one that recorded none', () => {
    const { root } = repo();
    captured(root, '1'.repeat(40), ['C1']);
    expect(shownProblems(BODY, root, ['src/page.tsx'])[0]).toContain(
      'recorded a tree of the code it ran that this repository cannot read (pruned, or from another clone)',
    );
  });

  it('refuses a Shown: claim when git ignores a path this ship sends, which no capture records', () => {
    const { root } = repo();
    writeFileSync(join(root, '.gitignore'), 'gen.ts\n');
    captured(root, workingTree(root) ?? '', ['C1']);
    writeFileSync(join(root, 'gen.ts'), 'export const generated = 1;\n');
    expect(shownProblems(BODY, root, ['src/page.tsx', 'gen.ts'])).toEqual([
      'C1 says Shown: but git ignores `gen.ts`, which this ship sends, so no QA capture can record what ran there: say Not checked: instead',
    ]);
  });

  it("holds a --pr append's earlier paths to the blob its PR already holds", () => {
    const { root } = repo();
    writeFileSync(join(root, 'lib.ts'), 'export const v = 0;\n');
    captured(root, workingTree(root) ?? '', ['C1']);
    // The PR's first commit sent lib.ts at v1, after the capture ran v0; this append sends page.tsx.
    const record = (sent: string) => shippedEarlier(root, 'lib.ts', sent);
    record('export const v = 1;\n');
    expect(shownProblems(BODY, root, ['src/page.tsx'], 'feat')[0]).toMatch(/ at `lib\.ts`: re-run/);
    expect(shownProblems(BODY, root, ['src/page.tsx'])).toEqual([]);
    record('export const v = 0;\n');
    expect(shownProblems(BODY, root, ['src/page.tsx'], 'feat')).toEqual([]);
    // Briefed again, under any spelling: what this ship sends, not what the PR held, is compared.
    writeFileSync(join(root, 'lib.ts'), 'export const v = 2;\n');
    captured(root, workingTree(root) ?? '', ['C1']);
    expect(shownProblems(BODY, root, ['./lib.ts'], 'feat')).toEqual([]);
  });

  it('compares an earlier path whose name holds a newline, and spells the name out', () => {
    const { root } = repo();
    const name = 'odd\nname.ts';
    writeFileSync(join(root, name), 'v0\n');
    captured(root, workingTree(root) ?? '', ['C1']);
    shippedEarlier(root, name, 'v0\n');
    expect(shownProblems(BODY, root, ['src/page.tsx'], 'feat')).toEqual([]);
    shippedEarlier(root, name, 'v1\n');
    expect(shownProblems(BODY, root, ['src/page.tsx'], 'feat')[0]).toContain(
      ' at `odd\\nname.ts`: re-run',
    );
  });

  it('prints any path as one code span that cannot end a line or open a comment', () => {
    expect(pathList(['a\tb', '<!-- devkit:x', 'c`d', 'e', 'f'])).toBe(
      '`a\\tb`, `<\u200b!-- devkit:x`, ``c`d`` and 2 more',
    );
    // DEL, a C1 control (a terminal's CSI), a bidi override and a line separator are spelled out too.
    expect(pathList(['a\u007fb\u009bc', 'x\u202eexe.txt', 'p\u2028q\u{e0041}'])).toBe(
      '`a\\u007fb\\u009bc`, `x\\u202eexe.txt`, `p\\u2028q\\u{e0041}`',
    );
    // A name that spells an escape itself never prints like the character it names.
    expect([pathList(['a\\u0007b']), pathList(['a\u0007b'])]).toEqual([
      '`a\\\\u0007b`',
      '`a\\u0007b`',
    ]);
  });

  it('leaves a claim with no Shown: line alone', () => {
    const { root } = repo();
    expect(
      shownProblems('### C1 · The bar shows a tile\nNot checked: by hand\n', root, [
        'src/page.tsx',
      ]),
    ).toEqual([]);
  });
});

describe('claims-check on the evidence CLI', () => {
  const RUN = fileURLToPath(new URL('../run.mts', import.meta.url));
  const run = (...args: string[]) =>
    spawnSync('node', [RUN, ...args], { input: '## Why\nx\n', encoding: 'utf8' });

  it('takes the briefed paths after --, and no other command takes a stray argument', () => {
    const { root } = repo();
    expect(run('claims-check', '--cwd', root, '--', 'src/page.tsx').status).toBe(0);
    const stray = run('body', 'stray');
    expect([stray.status, stray.stderr.trim()]).toEqual([
      1,
      "evidence: body: unexpected argument 'stray'",
    ]);
  });
});
