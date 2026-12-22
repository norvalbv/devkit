import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { evidenceDir } from '../lib/machine/manifest.mts';
import { attachCapture } from '../lib/ship/evidence/attach.mts';
import {
  publishMedia,
  publishRenders,
  withPrEvidenceLock,
} from '../lib/ship/evidence/publish-media.mts';
import { TEXT_CAP } from '../lib/ship/evidence/media.mts';
import { handOffRenders, rendersHandoff } from '../lib/ship/evidence/renders/handoff.mts';

const temps: string[] = [];
const savedPath = process.env.PATH;

afterEach(() => {
  process.env.PATH = savedPath;
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const stateSchema = z.object({
  body: z.string(),
  head: z.string(),
  base: z.string(),
  attachCalls: z.number(),
  attach: z.boolean(),
  failAttach: z.boolean().default(false),
  state: z.string().default('OPEN'),
});
type GhState = z.infer<typeof stateSchema>;

/** A `gh` holding one PR in a JSON file; `--attach` resolves `![…](./file)` from its cwd like gh 2.102,
 * rewriting matches in place (a video to a bare URL) and appending the rest. */
const FAKE_GH = `
const fs = require('node:fs'), path = require('node:path');
const file = process.env.FAKE_GH_STATE, s = JSON.parse(fs.readFileSync(file, 'utf8'));
const a = process.argv.slice(2);
if (a[0] === 'pr' && a[1] === 'view') {
  const pull = { title: 't', body: s.body, headRefOid: s.head, baseRefOid: s.base };
  process.stdout.write(JSON.stringify({ ...pull, state: s.state || 'OPEN', baseRefName: 'main' }));
} else if (a[0] === 'pr' && a[1] === 'edit' && a.includes('--help')) {
  process.stdout.write(s.attach ? 'Use --attach to upload an image or video.' : 'Edit a pull request.');
} else if (a[0] === 'pr' && a[1] === 'edit') {
  const src = a[a.indexOf('--body-file') + 1];
  let body = src === '-' ? fs.readFileSync(0, 'utf8') : fs.readFileSync(src, 'utf8');
  const files = a.flatMap((x, i) => (x === '--attach' ? [a[i + 1]] : []));
  if (files.length) s.attachCalls += 1;
  if (files.length && s.failAttach) {
    fs.writeFileSync(file, JSON.stringify(s));
    process.exit(1);
  }
  for (const f of files) {
    const url = 'https://github.com/user-attachments/assets/' + path.basename(f).replace(/\\W/g, '');
    const video = f.endsWith('.webm');
    let matched = false;
    body = body.replace(/!\\[([^\\]]*)\\]\\((\\.\\/[^)]+)\\)/g, (all, alt, ref) => {
      if (path.resolve(ref) !== path.resolve(f)) return all;
      matched = true;
      return video ? url : '![' + alt + '](' + url + ')';
    });
    if (!matched) body += '\\n\\n' + (video ? url : '![' + path.parse(f).name + '](' + url + ')');
  }
  s.body = body;
  fs.writeFileSync(file, JSON.stringify(s));
}
`;

function git(root: string, args: string[]): string {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
}

/** A repo whose second commit is the shipped head, a fake gh on PATH, and an empty PR body. */
function shipped(attach = true) {
  const root = mkdtempSync(join(tmpdir(), 'qa-media-'));
  temps.push(root);
  git(root, ['init', '-q', '-b', 'main']);
  git(root, ['remote', 'add', 'origin', 'https://github.com/o/r.git']);
  const commit = (message: string) =>
    git(root, [
      '-c',
      'core.hooksPath=/dev/null',
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@t',
      'commit',
      '-qm',
      message,
    ]);
  writeFileSync(join(root, 'README.md'), 'base\n');
  git(root, ['add', '.']);
  commit('base');
  const base = git(root, ['rev-parse', 'HEAD']);
  mkdirSync(join(root, 'src'));
  writeFileSync(join(root, 'src', 'page.html'), '<h1>after</h1>\n');
  git(root, ['add', '.']);
  commit('head');
  const head = git(root, ['rev-parse', 'HEAD']);
  const bin = join(root, '.fake-bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'gh'), `#!${process.execPath}\n${FAKE_GH}`);
  chmodSync(join(bin, 'gh'), 0o755);
  const state = join(root, '.gh-state.json');
  const initial: GhState = {
    body: 'caller text',
    head,
    base,
    attachCalls: 0,
    attach,
    state: 'OPEN',
  };
  writeFileSync(state, JSON.stringify(initial));
  process.env.PATH = `${bin}:${savedPath}`;
  process.env.FAKE_GH_STATE = state;
  const read = (): GhState => stateSchema.parse(JSON.parse(readFileSync(state, 'utf8')));
  return { root, head, read };
}

/** A passing `click` flow captured on `tree`, as `devkit machine run` writes it; `keep` adds it to the
 * flows already recorded, and `claims` tags its still as step 1 showing them. */
function captured(
  root: string,
  tree: string,
  flow = 'click',
  passed = true,
  keep = false,
  claims: string[] = [],
): void {
  const dir = evidenceDir(root);
  mkdirSync(dir, { recursive: true });
  const files = [`${flow}.webm`, `${flow}.final.png`];
  const entries = files.map((file) => {
    writeFileSync(join(dir, file), `bytes of ${file}`);
    const sha256 = createHash('sha256').update(`bytes of ${file}`).digest('hex');
    const kind = file.endsWith('.webm') ? 'video' : 'screenshot';
    const facts = {
      sourceHead: 'a'.repeat(40),
      dirty: true,
      tree,
      capturedAt: '2026-10-23T00:00:00.000Z',
    };
    const entry = { file, kind, flow, passed, sha256, bytes: 16, ...facts };
    const step = { number: 1, title: 'final', claims };
    return kind === 'screenshot' && claims.length ? { ...entry, step } : entry;
  });
  const kept = keep ? JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')).entries : [];
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ entries: [...kept, ...entries] }));
}

const args = (root: string, head: string, pr = '7') => ({ source: root, repo: 'o/r', pr, head });

describe('ship attaches the QA capture to the PR', () => {
  it('records nothing as sent when the body is too long to write, so a shorter one still uploads', () => {
    const { root, head, read } = shipped();
    captured(root, git(root, ['rev-parse', 'HEAD^{tree}']));
    const state = z.string().parse(process.env.FAKE_GH_STATE);
    writeFileSync(state, JSON.stringify({ ...read(), body: 'y'.repeat(70_000) }));
    expect(() => publishMedia(args(root, head))).toThrow(/over GitHub's 65,536 limit/);
    expect(existsSync(join(evidenceDir(root), 'uploads.json'))).toBe(false);
    writeFileSync(state, JSON.stringify({ ...read(), body: 'caller text' }));
    publishMedia(args(root, head));
    expect(read().attachCalls).toBe(1);
  });

  it('uploads the video and final screenshot in one gh call, inside the evidence block', () => {
    const { root, head, read } = shipped();
    captured(root, git(root, ['rev-parse', 'HEAD^{tree}']));
    publishMedia(args(root, head));
    const { body, attachCalls } = read();
    expect(attachCalls).toBe(1);
    expect(body.startsWith('caller text')).toBe(true);
    expect(body).toContain('<b>QA capture</b>');
    expect(body).toMatch(/^https:\/\/github\.com\/user-attachments\/assets\/\w+webm$/m);
    expect(body).toMatch(
      /!\[click final\]\(https:\/\/github\.com\/user-attachments\/assets\/\w+png\)/,
    );
    expect(body).not.toContain('./');
    const uploads = JSON.parse(readFileSync(join(evidenceDir(root), 'uploads.json'), 'utf8'));
    expect(Object.values(uploads)).toEqual([
      'https://github.com/o/r/pull/7',
      'https://github.com/o/r/pull/7',
    ]);
  });

  it('never uploads the same capture twice when the PR is shipped again', () => {
    const { root, head, read } = shipped();
    captured(root, git(root, ['rev-parse', 'HEAD^{tree}']));
    publishMedia(args(root, head));
    const first = read().body;
    publishMedia(args(root, head));
    expect(read()).toMatchObject({ attachCalls: 1, body: first });
  });

  it('never retries an upload that failed, and names it on the next ship', () => {
    const { root, head, read } = shipped();
    captured(root, git(root, ['rev-parse', 'HEAD^{tree}']));
    const state = process.env.FAKE_GH_STATE ?? '';
    writeFileSync(state, JSON.stringify({ ...read(), failAttach: true }));
    publishMedia(args(root, head));
    expect(read().attachCalls).toBe(1);
    expect(read().body).toContain('upload failed');
    writeFileSync(state, JSON.stringify({ ...read(), failAttach: false }));
    publishMedia(args(root, head));
    expect(read().attachCalls).toBe(1);
    expect(read().body).toContain('upload failed on an earlier ship and is never retried');
  });

  it('attaches a capture older than the code the PR ships, naming where, in its claim too', () => {
    const { root, head, read } = shipped();
    const state = z.string().parse(process.env.FAKE_GH_STATE);
    const body = '### C1 · The page says after\nShown: QA step 1\n';
    writeFileSync(state, JSON.stringify({ ...read(), body }));
    captured(root, git(root, ['rev-parse', 'HEAD~1^{tree}']), 'click', true, false, ['C1']);
    publishMedia(args(root, head));
    expect(read().attachCalls).toBe(1);
    expect(read().body).toContain('**click** · recorded before later edits to `src/page.html` ·');
    expect(read().body).toMatch(
      /> ⚠️ \*\*Shown on earlier code\*\* · \[click step 1\]\(\S+\) · recorded before later edits to `src\/page\.html`\n/,
    );
  });

  it('names three of the edited files and counts the rest, and never guesses at an unknown tree', () => {
    const { root, head, read } = shipped();
    const files = ['b.ts', 'c.ts', 'd.ts', 'e.ts'];
    for (const file of files) writeFileSync(join(root, 'src', file), 'x\n');
    git(root, ['add', 'src']);
    git(root, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--no-verify', '-mx']);
    const tip = git(root, ['rev-parse', 'HEAD']);
    const state = z.string().parse(process.env.FAKE_GH_STATE);
    writeFileSync(state, JSON.stringify({ ...read(), head: tip }));
    captured(root, git(root, ['rev-parse', `${head}^{tree}`]));
    captured(root, '1'.repeat(40), 'pruned', true, true);
    publishMedia(args(root, tip));
    expect(read().body).toContain(
      '**click** · recorded before later edits to `src/b.ts`, `src/c.ts`, `src/d.ts` and 1 more ·',
    );
    expect(read().body).toContain(
      '**pruned** · recorded on code that cannot be compared with what this PR ships ·',
    );
  });

  it('counts a capture as current when only files the app does not run changed after it', () => {
    const { root, read } = shipped();
    const recorded = git(root, ['rev-parse', 'HEAD^{tree}']);
    writeFileSync(
      join(root, 'guard.config.json'),
      JSON.stringify({
        evidence: { command: ['t', '{files}', '{report}'], supportPaths: ['qa/**'] },
      }),
    );
    writeFileSync(join(root, '.git', 'info', 'exclude'), 'gen.ts\nguard.config.json\n');
    mkdirSync(join(root, 'qa'));
    for (const file of ['src/page.test.ts', 'qa/data.ts', 'README.md', 'gen.ts'])
      writeFileSync(join(root, file), 'later\n');
    // Committed as ship does, from an index of its own: the checkout never tracks the ignored file.
    git(root, ['add', '-f', 'src', 'qa', 'README.md', 'gen.ts']);
    const tree = git(root, ['write-tree']);
    const identity = ['-c', 'user.name=t', '-c', 'user.email=t@t'];
    const tip = git(root, [...identity, 'commit-tree', tree, '-p', 'HEAD', '-m', 'later']);
    git(root, ['reset', '-q']);
    const state = z.string().parse(process.env.FAKE_GH_STATE);
    writeFileSync(state, JSON.stringify({ ...read(), head: tip }));
    captured(root, recorded);
    publishMedia(args(root, tip));
    expect(read().body).toContain('**click** · ran the code this PR ships');
  });

  it('does not attach a capture already attached to another PR', () => {
    const { root, head, read } = shipped();
    captured(root, git(root, ['rev-parse', 'HEAD^{tree}']));
    publishMedia(args(root, head, '7'));
    publishMedia(args(root, head, '8'));
    expect(read().attachCalls).toBe(1);
    expect(read().body).toContain('already attached to https://github.com/o/r/pull/7');
  });

  it('never copies a manifest entry that names a path outside the evidence dir or a non-hex tree', () => {
    const { root, head, read } = shipped();
    captured(root, git(root, ['rev-parse', 'HEAD^{tree}']));
    const manifest = join(evidenceDir(root), 'manifest.json');
    const tampered = readFileSync(manifest, 'utf8')
      .replace('"click.webm"', '"../../secret.webm"')
      .replace(/"tree":"[0-9a-f]+"/, '"tree":"--output=/tmp/x"');
    writeFileSync(manifest, tampered);
    publishMedia(args(root, head));
    expect(read().attachCalls).toBe(0);
    expect(read().body).toContain('not one `devkit machine run` writes');
  });

  it('accepts a flow name that starts with `_`, `-` or `.`, as `devkit machine run` writes them', () => {
    const { root, head, read } = shipped();
    captured(root, git(root, ['rev-parse', 'HEAD^{tree}']), '_login');
    publishMedia(args(root, head));
    expect(read().attachCalls).toBe(1);
    expect(read().body).toContain('**_login** · ran the code this PR ships');
  });

  it('names a capture whose file changed after it was recorded instead of uploading it', () => {
    const { root, head, read } = shipped();
    captured(root, git(root, ['rev-parse', 'HEAD^{tree}']));
    writeFileSync(join(evidenceDir(root), 'click.webm'), 'different bytes');
    publishMedia(args(root, head));
    expect(read().attachCalls).toBe(0);
    expect(read().body).toContain(
      '`click`: not uploaded, its file changed or went missing after it was captured',
    );
  });

  it('never uploads a failed flow', () => {
    const { root, head, read } = shipped();
    captured(root, git(root, ['rev-parse', 'HEAD^{tree}']), 'click', false);
    publishMedia(args(root, head));
    expect(read().attachCalls).toBe(0);
    expect(read().body).toContain('`click`: not uploaded, the flow failed');
  });

  it('changes nothing when gh cannot attach files, or the PR head moved on', () => {
    const old = shipped(false);
    captured(old.root, git(old.root, ['rev-parse', 'HEAD^{tree}']));
    publishMedia(args(old.root, old.head));
    expect(old.read()).toMatchObject({ attachCalls: 0, body: 'caller text' });
    const moved = shipped();
    captured(moved.root, git(moved.root, ['rev-parse', 'HEAD^{tree}']));
    publishMedia(args(moved.root, 'f'.repeat(40)));
    expect(moved.read()).toMatchObject({ attachCalls: 0, body: 'caller text' });
    expect(existsSync(join(evidenceDir(moved.root), 'uploads.json'))).toBe(false);
  });
});

/** `attachCapture`'s exit code and what it told the agent. */
function attached(root: string, target: string | undefined) {
  const lines: string[] = [];
  const spy = vi
    .spyOn(console, 'error')
    .mockImplementation((line) => void lines.push(String(line)));
  try {
    return { code: attachCapture(root, target), said: lines.join('\n') };
  } finally {
    spy.mockRestore();
  }
}

describe('devkit machine attach puts a capture recorded after the ship into its PR', () => {
  it('uploads it once to the PR it names, then reports it already there', () => {
    const { root, read } = shipped();
    captured(root, git(root, ['rev-parse', 'HEAD^{tree}']));
    expect(attached(root, '7')).toMatchObject({
      code: 0,
      said: expect.stringContaining('attached to #7'),
    });
    expect(read().body).toContain('<b>QA capture</b>');
    expect(attached(root, 'https://github.com/o/r/pull/7/files')).toMatchObject({
      code: 0,
      said: expect.stringContaining('already in #7: click.webm, click.final.png'),
    });
    expect(read().attachCalls).toBe(1);
  });

  it('fails while any apt capture is still not in the PR, even with another one already there', () => {
    const { root, read } = shipped();
    const tree = git(root, ['rev-parse', 'HEAD^{tree}']);
    captured(root, tree);
    expect(attached(root, '7').code).toBe(0);
    captured(root, tree, 'login', true, true);
    writeFileSync(process.env.FAKE_GH_STATE ?? '', JSON.stringify({ ...read(), attach: false }));
    const { code, said } = attached(root, '7');
    expect(code).toBe(1);
    expect(said).toContain('already in #7: click.webm');
    expect(said).toContain('needs gh 2.99 or newer');
  });

  it('keeps failing on a rerun while a capture whose upload failed is still not in the PR', () => {
    const { root, read } = shipped();
    const tree = git(root, ['rev-parse', 'HEAD^{tree}']);
    captured(root, tree);
    expect(attached(root, '7').code).toBe(0);
    captured(root, tree, 'login', true, true);
    const state = process.env.FAKE_GH_STATE ?? '';
    writeFileSync(state, JSON.stringify({ ...read(), failAttach: true }));
    expect(attached(root, '7').code).toBe(1);
    writeFileSync(state, JSON.stringify({ ...read(), failAttach: false }));
    const rerun = attached(root, '7');
    expect(rerun.code).toBe(1);
    expect(rerun.said).toContain('`login.webm`: its upload failed on an earlier ship');
    expect(read().attachCalls).toBe(2);
  });

  it('attaches a capture older than the PR, and says the PR marks it so', () => {
    const { root, read } = shipped();
    captured(root, git(root, ['rev-parse', 'HEAD~1^{tree}']));
    const { code, said } = attached(root, '7');
    expect(code).toBe(0);
    expect(said).toContain('click: recorded before later edits to `src/page.html`; the PR says so');
    expect(read().attachCalls).toBe(1);
  });

  it('refuses a merged PR, a PR of another repo, a missing PR and an empty capture', () => {
    const { root, read } = shipped();
    expect(attached(root, '7').said).toContain('no capture in this worktree');
    captured(root, git(root, ['rev-parse', 'HEAD^{tree}']));
    expect(attached(root, undefined).said).toContain(
      'usage: devkit machine attach <pr-number|pr-url>',
    );
    expect(attached(root, 'https://github.com/x/fork/pull/7').said).toContain('is not in o/r');
    const state = process.env.FAKE_GH_STATE ?? '';
    writeFileSync(state, JSON.stringify({ ...read(), state: 'MERGED' }));
    expect(attached(root, '7')).toMatchObject({
      code: 1,
      said: expect.stringContaining('#7 is merged'),
    });
    expect(read()).toMatchObject({ attachCalls: 0, body: 'caller text' });
  });

  it("waits for nobody: a ship publishing the same PR's evidence makes it stop and say so", () => {
    const { root, read } = shipped();
    captured(root, git(root, ['rev-parse', 'HEAD^{tree}']));
    const result = withPrEvidenceLock(root, { repo: 'o/r', pr: '7' }, () => attached(root, '7'), 0);
    expect(result).toMatchObject({
      code: 1,
      said: expect.stringContaining('a devkit ship is publishing #7'),
    });
    expect(read().attachCalls).toBe(0);
  });
});

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

describe('ship uploads the claim renders its red and green runs wrote', () => {
  /** A PR whose body makes claim C1, and a handoff dir holding the renders each run wrote. */
  function rendered(files: [string, string, string][]) {
    const pr = shipped();
    const state = z.string().parse(process.env.FAKE_GH_STATE);
    const s = stateSchema.parse(JSON.parse(readFileSync(state, 'utf8')));
    writeFileSync(
      state,
      JSON.stringify({ ...s, body: '### C1 · The bar shows a tile\nNot checked: by hand\n' }),
    );
    const handoff = join(pr.root, 'handoff');
    for (const [run, name, bytes] of files) {
      mkdirSync(join(handoff, run), { recursive: true });
      // An image render is an image by its own first bytes; text named .png is refused.
      const png = name.endsWith('.png') && !bytes.startsWith('text:');
      writeFileSync(
        join(handoff, run, name),
        png ? Buffer.concat([PNG, Buffer.from(bytes)]) : bytes,
      );
    }
    return { ...pr, handoff };
  }

  it('shows each claim render base beside head under its claim, uploading them in one gh call', () => {
    const { head, read, handoff } = rendered([
      ['red', 'C1-tile.png', 'base pixels'],
      ['green', 'C1-tile.png', 'head pixels'],
      ['green', 'C1-new.png', 'new pixels'],
      ['green', 'C9-stray.png', 'stray'],
    ]);
    const said = publishRenders({ repo: 'o/r', pr: '7', head, handoff });
    const { body, attachCalls } = read();
    expect(attachCalls).toBe(1);
    expect(said[0]).toBe('uploaded 3 of 3 render file(s)');
    expect(said).toContain('`C9-stray.png`: not shown, the PR body makes no claim C9');
    const c1 = body.slice(body.indexOf('### C1'), body.indexOf('<!-- devkit:evidence:begin -->'));
    const img = (alt: string) =>
      `<img src="https://github.com/user-attachments/assets/\\w+png" width="320" alt="${alt}">`;
    expect(c1).toContain('> 🖼️ **Before / after** · `tile`');
    expect(c1).toMatch(
      new RegExp(`> \\| ${img('C1-tile.png before')} \\| ${img('C1-tile.png after')} \\|`),
    );
    expect(c1).toContain('> | no render from the base run |');
    expect(body).not.toContain('](./');
    // A second run finds every file already in the PR and uploads nothing.
    publishRenders({ repo: 'o/r', pr: '7', head, handoff });
    expect(read().attachCalls).toBe(1);
  });

  it('never uploads a file named like an image whose bytes are not one', () => {
    const { head, read, handoff } = rendered([['green', 'C1-secret.png', 'text: a token']]);
    const said = publishRenders({ repo: 'o/r', pr: '7', head, handoff });
    expect(read().attachCalls).toBe(0);
    expect(said).toContain('`green/C1-secret.png`: not uploaded, not an image file');
  });

  it('says under the claim that an upload failed, rather than still uploading', () => {
    const { head, read, handoff } = rendered([['green', 'C1-tile.png', 'head pixels']]);
    const state = z.string().parse(process.env.FAKE_GH_STATE);
    writeFileSync(state, JSON.stringify({ ...read(), failAttach: true }));
    const said = publishRenders({ repo: 'o/r', pr: '7', head, handoff });
    expect(said[0]).toBe('uploaded 0 of 1 render file(s)');
    expect(read().body).toContain(
      '| no render from the base run | not in the PR: its upload failed |',
    );
  });

  it('reads only a private handoff dir under the git dir, and never a symlinked render in it', () => {
    const { root, head, read, handoff } = rendered([['green', 'C1-tile.png', 'head pixels']]);
    expect(rendersHandoff(root, 'o/r', '7', head)).toBe(
      join(realpathSync(root), '.git', 'devkit', 'renders', `o--r-7-${head.slice(0, 12)}`),
    );
    writeFileSync(join(root, 'private.png'), Buffer.concat([PNG, Buffer.from('private')]));
    symlinkSync(join(root, 'private.png'), join(handoff, 'green', 'C1-leak.png'));
    // A directory others can write into is refused, and left for its owner to remove.
    chmodSync(handoff, 0o777);
    const said = publishRenders({ repo: 'o/r', pr: '7', head, handoff });
    expect(said[0]).toMatch(/is not this user's own private directory; nothing was uploaded$/);
    expect(existsSync(handoff)).toBe(true);
    chmodSync(handoff, 0o700);
    publishRenders({ repo: 'o/r', pr: '7', head, handoff });
    expect(read().body).not.toContain('C1-leak');
    // The publisher removes its own handoff once done, under the lock its caller holds.
    expect(existsSync(handoff)).toBe(false);
  });

  it('never reads a render past the size limit, so one huge file cannot stop the others', () => {
    const { root, head, read, handoff } = rendered([['green', 'C1-tile.png', 'head pixels']]);
    const huge = join(handoff, 'green', 'C1-huge.png');
    writeFileSync(huge, PNG);
    truncateSync(huge, 2 ** 31 + 1);
    const said = publishRenders({ repo: 'o/r', pr: '7', head, handoff });
    expect(said).toContain('`green/C1-huge.png`: not uploaded, over the 10 MB limit');
    expect(read().attachCalls).toBe(1);
    expect(read().body).toContain('not in the PR: over the 10 MB limit');
    // A run's oversized render reaches the handoff by its size alone, its bytes never copied.
    const evidence = join(root, 'evidence');
    mkdirSync(join(evidence, 'artifacts', 'green'), { recursive: true });
    writeFileSync(join(evidence, 'artifacts', 'green', 'C1-huge.png'), PNG);
    truncateSync(join(evidence, 'artifacts', 'green', 'C1-huge.png'), 11 * 1024 * 1024);
    const again = join(root, 'handoff-huge');
    handOffRenders(evidence, again);
    const copied = readFileSync(join(again, 'green', 'C1-huge.png'));
    expect([copied.length, copied.subarray(0, 4).equals(PNG.subarray(0, 4))]).toEqual([
      11 * 1024 * 1024,
      false,
    ]);
    // A text past the size the renders step diffs is handed off the same way, never read in full.
    writeFileSync(join(evidence, 'artifacts', 'green', 'C1-big.txt'), 'x'.repeat(TEXT_CAP + 1));
    handOffRenders(evidence, again);
    expect(readFileSync(join(again, 'green', 'C1-big.txt'), 'utf8')).toBe(
      '\0'.repeat(TEXT_CAP + 1),
    );
  });

  it("shows a claim's text renders as a diff of base and head, with no upload", () => {
    const { head, read, handoff } = rendered([
      ['red', 'C1-close.txt', 'button "Close"\n  size: 32\n'],
      ['green', 'C1-close.txt', 'button "Close"\n  size: 44\n'],
      ['green', 'C1-roles.yml', '- button: Close\n'],
    ]);
    publishRenders({ repo: 'o/r', pr: '7', head, handoff });
    const { body, attachCalls } = read();
    expect(attachCalls).toBe(0);
    const c1 = body.slice(body.indexOf('### C1'), body.indexOf('<!-- devkit:evidence:begin -->'));
    expect(c1).toContain(
      '> 📄 **Text before / after** · `close` · 2 lines removed or added\n>\n> <details><summary>Diff</summary>\n>\n> ```diff\n>  button "Close"\n> -  size: 32\n> +  size: 44\n> ```\n>\n> </details>',
    );
    expect(c1).toContain('> 📄 **Text before / after** · `roles` · only the head run wrote it');
  });

  it('never follows a symlink a run left in its artifacts dir', () => {
    const { root, head, read, handoff } = rendered([['green', 'C1-tile.png', 'head pixels']]);
    writeFileSync(join(root, 'secret.txt'), 'do not upload');
    symlinkSync(join(root, 'secret.txt'), join(handoff, 'green', 'C1-leak.png'));
    const evidence = join(root, 'evidence');
    mkdirSync(join(evidence, 'artifacts', 'green'), { recursive: true });
    for (const name of ['C1-tile.png', 'C1-leak.png'])
      cpSync(join(handoff, 'green', name), join(evidence, 'artifacts', 'green', name), {
        verbatimSymlinks: true,
      });
    const again = join(root, 'handoff-2');
    expect(handOffRenders(evidence, again)).toBe(1);
    publishRenders({ repo: 'o/r', pr: '7', head, handoff: again });
    expect(read().body).not.toContain('C1-leak');
  });

  it('names a render file neither pattern takes, rather than dropping it unseen', () => {
    const { root, head, read } = rendered([['green', 'C1-tile.png', 'head pixels']]);
    const green = join(root, 'evidence', 'artifacts', 'green');
    mkdirSync(green, { recursive: true });
    const long = `C1-${'x'.repeat(81)}.txt`;
    for (const name of [long, 'C1-Tile.PNG', 'C1-@someone.PNG'])
      writeFileSync(join(green, name), 'never read');
    const near = join(root, 'handoff-near');
    expect(handOffRenders(join(root, 'evidence'), near)).toBe(0);
    expect(readFileSync(join(near, 'green', long), 'utf8')).toBe('');
    publishRenders({ repo: 'o/r', pr: '7', head, handoff: near });
    const { body } = read();
    expect(body).toContain(`- C1-Tile.PNG: not shown, a claim render is named \`C<n>-`);
    expect(body).toContain(`- ${long}: not shown`);
    expect(body).toContain('- C1-@\u200bsomeone.PNG: not shown');
    // Past twelve such notes, the rest are counted, not listed.
    for (let n = 0; n < 13; n++) writeFileSync(join(green, `C2-n${n}.PNG`), 'never read');
    const many = join(root, 'handoff-many');
    handOffRenders(join(root, 'evidence'), many);
    publishRenders({ repo: 'o/r', pr: '7', head, handoff: many });
    expect(read().body).toContain('- … and 4 more not listed');
  });
});
