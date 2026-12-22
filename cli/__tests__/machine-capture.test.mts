import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type Page } from 'playwright-core';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { appPage, runFlow, videoSize, VIEWPORT } from '../lib/machine/flow.mts';
import {
  evidenceDir,
  provenance,
  readManifest,
  recordFlow,
  workingTree,
} from '../lib/machine/manifest.mts';
import { sha256 } from '../lib/fs-helpers.mts';
import { testExecFileSync } from './_helpers.mts';

const PAGE = `<h1 id="t">machine fixture</h1><button id="b" onclick="t.textContent='clicked'">Go</button>`;
const browserReady = await chromium.launch().then(
  (browser) => browser.close().then(() => true),
  () => false,
);

const temps: string[] = [];
let server: Server;
let url: string;

beforeAll(async () => {
  server = createServer((_, res) => res.end(PAGE));
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', () => done()));
  // SAFETY: a server listening on a TCP port reports its address as AddressInfo, never a string.
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => server.close());

afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function repo(): string {
  const root = mkdtempSync(join(tmpdir(), 'machine-capture-'));
  temps.push(root);
  execFileSync('git', ['init', '-q', '-b', 'main', root]);
  writeFileSync(join(root, 'README.md'), 'fixture\n');
  execFileSync('git', ['add', '.'], { cwd: root });
  testExecFileSync(
    'git',
    [
      '-c',
      'core.hooksPath=/dev/null',
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@t',
      'commit',
      '-qm',
      'init',
    ],
    { cwd: root },
  );
  return root;
}

function flowFile(root: string, name: string, body: string): string {
  const file = join(root, `${name}.mjs`);
  writeFileSync(
    file,
    `import assert from 'node:assert/strict';\nexport default async ({ page, url, shot, step, exec }) => {\n${body}\n};\n`,
  );
  return file;
}

async function capture(root: string, flowPath: string) {
  const profile = mkdtempSync(join(tmpdir(), 'machine-profile-'));
  temps.push(profile);
  const evidence = evidenceDir(root);
  return {
    evidence,
    result: await runFlow({ root, flowPath, url, profile, evidence, pace: PACE }),
  };
}

/** Holds a twentieth as long as a real run's, so a step costs a test well under a second. */
const PACE = 0.05;
const stepOf = (title: string, body: string, options = '') =>
  `await step(${JSON.stringify(title)}, async () => {\n${body}\n}${options});`;
const CLICK = stepOf(
  'Click Go',
  `await page.goto(url);\nawait shot('start');\nawait page.click('#b');\nawait page.locator('#t', { hasText: 'clicked' }).waitFor();`,
  `, { focus: page.locator('#t') }`,
);
const OPEN = stepOf('Open the page', 'await page.goto(url);');

describe.runIf(browserReady)('machine capture (headless browser)', () => {
  it('records a passing flow as a video plus its named shots and one still per step, all passed', async () => {
    const root = repo();
    const { evidence, result } = await capture(root, flowFile(root, 'click', CLICK));
    expect(result).toMatchObject({
      flow: 'click',
      error: undefined,
      warning: undefined,
      passed: true,
    });
    const files = readManifest(evidence).map(({ file, kind, passed }) => ({ file, kind, passed }));
    expect(files).toEqual([
      { file: 'click.webm', kind: 'video', passed: true },
      { file: 'click.start.png', kind: 'screenshot', passed: true },
      { file: 'click.step1-click-go.png', kind: 'screenshot', passed: true },
    ]);
    for (const { file, bytes, tree } of readManifest(evidence)) {
      expect(existsSync(join(evidence, file))).toBe(true);
      expect(bytes).toBeGreaterThan(0);
      expect(tree).toMatch(/^[0-9a-f]{40}$/);
    }
  }, 60_000);

  it('records a throwing flow as failed and keeps its video locally', async () => {
    const root = repo();
    const flow = flowFile(
      root,
      'wrong',
      `await page.goto(url);\nassert.equal(await page.locator('#t').textContent(), 'nope');`,
    );
    const { evidence, result } = await capture(root, flow);
    expect(result.passed).toBe(false);
    expect(result.error).toMatch(/nope/);
    expect(readManifest(evidence)).toMatchObject([
      { file: 'wrong.webm', passed: false, script: sha256(flow), error: result.error },
    ]);
  }, 60_000);

  it('leaves a run that failed for want of a desktop free to run again', async () => {
    const root = repo();
    const { evidence, result } = await capture(root, flowFile(root, 'desk', "exec(['ls']);"));
    expect(result.error).toBe('exec needs full mode: `devkit machine up --full`');
    expect(readManifest(evidence)[0].script).toBeUndefined();
  }, 60_000);

  it('records a flow that cannot even be imported as failed, with its video', async () => {
    const root = repo();
    const broken = join(root, 'broken.mjs');
    writeFileSync(broken, 'export default async ({ page }) => { this is not javascript };\n');
    const { evidence, result } = await capture(root, broken);
    expect(result.passed).toBe(false);
    expect(readManifest(evidence)).toMatchObject([{ file: 'broken.webm', passed: false }]);
  }, 60_000);

  it('lists a screenshot taken twice under one name once', async () => {
    const root = repo();
    const twice = stepOf('Twice', `await page.goto(url);\nawait shot('x');\nawait shot('x');`);
    const { evidence } = await capture(root, flowFile(root, 'twice', twice));
    expect(readManifest(evidence).map(({ file }) => file)).toEqual([
      'twice.webm',
      'twice.x.png',
      'twice.step1-twice.png',
    ]);
  }, 60_000);

  it('fails a flow that called no step, naming the remedy, and keeps its own error when it threw', async () => {
    const root = repo();
    const bare = await capture(root, flowFile(root, 'bare', 'await page.goto(url);'));
    expect(bare.result).toMatchObject({ passed: false });
    expect(bare.result.error).toMatch(/called no step\(\): wrap each thing .* in `await step\(/);
    expect(readManifest(bare.evidence)).toMatchObject([{ file: 'bare.webm', passed: false }]);
    const threw = await capture(root, flowFile(root, 'threw', `throw new Error('own error');`));
    expect(threw.result.error).toBe('own error');
  }, 90_000);

  it("keeps each step's number, whole title and claims on its still, and none on a shot", async () => {
    const root = repo();
    const title = 'Pick the "tile" shape: logo & name, side by side at every width';
    const body = `${OPEN}\nawait shot('extra');\n${stepOf(title, '', ", { claim: ['C2', 'C10', 'C2'] }")}`;
    const { evidence, result } = await capture(root, flowFile(root, 'claims', body));
    expect(result.error).toBeUndefined();
    expect(readManifest(evidence).map(({ file, step }) => ({ file, step }))).toEqual([
      { file: 'claims.webm', step: undefined },
      {
        file: 'claims.step1-open-the-page.png',
        step: { number: 1, title: 'Open the page', claims: [] },
      },
      { file: 'claims.extra.png', step: undefined },
      {
        file: 'claims.step2-pick-the-tile-shape-logo-name-side-by-si.png',
        step: { number: 2, title, claims: ['C2', 'C10'] },
      },
    ]);
  }, 60_000);

  it('fails a step whose claim is not a claim id, before the step runs', async () => {
    const root = repo();
    const body = `${OPEN}\n${stepOf('Mislabelled', "throw new Error('ran');", ", { claim: 'claim one' }")}`;
    const { result } = await capture(root, flowFile(root, 'badclaim', body));
    expect(result.passed).toBe(false);
    expect(result.error).toBe(
      'step claim "claim one" is not a claim id: use the C<n> of the "### C<n> · …" heading in the PR body this step shows',
    );
    // A nested list reads as "C2" when coerced to text, so a regex alone would let it into the manifest.
    const nested = `${OPEN}\n${stepOf('Nested', '', ", { claim: ['C1', ['C2']] }")}`;
    const deep = await capture(root, flowFile(root, 'nested', nested));
    expect(deep.result.error).toMatch(/^step claim \["C2"\] is not a claim id/);
    expect(readManifest(deep.evidence).flatMap(({ step }) => step?.claims ?? [])).toEqual([]);
  }, 90_000);

  it('numbers steps a flow starts together apart, in caption and still alike', async () => {
    const root = repo();
    const body = `await page.goto(url);\nawait Promise.all([step('A', async () => {}), step('B', async () => {})]);`;
    const { evidence, result } = await capture(root, flowFile(root, 'pair', body));
    expect(result.error).toBeUndefined();
    expect(readManifest(evidence).map(({ file }) => file)).toEqual([
      'pair.webm',
      'pair.step1-a.png',
      'pair.step2-b.png',
    ]);
  }, 60_000);

  it('still stops the recording and returns, with a warning, when the page stops answering mid-run', async () => {
    const root = repo();
    const stuck = [
      OPEN,
      'void page.evaluate(() => { for (;;) {} }).catch(() => undefined);',
      'await new Promise((done) => setTimeout(done, 300));',
      "throw new Error('stuck page');",
    ].join('\n');
    const { evidence, result } = await capture(root, flowFile(root, 'stuck', stuck));
    expect(result).toMatchObject({ passed: false, error: 'stuck page' });
    expect(result.warning).toMatch(
      /captions and marks of this run may still be drawn over the app/,
    );
    expect(readManifest(evidence).map(({ file }) => file)).toContain('stuck.webm');
  }, 60_000);

  it("refuses a shot named like a step's own still", async () => {
    const root = repo();
    const { result } = await capture(
      root,
      flowFile(root, 'clash', `await shot('step1-click-go');`),
    );
    expect(result.error).toContain('shot name "step1-click-go" is a step\'s own still');
  }, 60_000);

  it("keeps each flow's shots in files of their own, and refuses a shot name it would rewrite", async () => {
    const root = repo();
    const { evidence } = await capture(root, flowFile(root, 'checkout-cart', OPEN));
    const cart = stepOf('Cart', `await page.goto(url);\nawait shot('cart-final');`);
    await capture(root, flowFile(root, 'checkout', cart));
    const shots = readManifest(evidence).filter(({ kind }) => kind === 'screenshot');
    expect(shots.map(({ file }) => file).sort()).toEqual([
      'checkout-cart.step1-open-the-page.png',
      'checkout.cart-final.png',
      'checkout.step1-cart.png',
    ]);
    const renamed = await capture(root, flowFile(root, 'spaced', "await shot('cart final');"));
    expect(renamed.result.error).toContain('shot name "cart final" may hold only');
  }, 90_000);

  it("replaces a flow's earlier entries and files when it runs again", async () => {
    const root = repo();
    const flow = flowFile(root, 'click', CLICK);
    const { evidence } = await capture(root, flow);
    writeFileSync(flow, `export default async ({ page, url, step }) => {\n${OPEN}\n};\n`);
    await capture(root, flow);
    expect(readManifest(evidence).map(({ file }) => file)).toEqual([
      'click.webm',
      'click.step1-open-the-page.png',
    ]);
    expect(existsSync(join(evidence, 'click.start.png'))).toBe(false);
  }, 90_000);
});

describe.runIf(browserReady)("machine capture (the app's own DevTools)", () => {
  /** A browser standing in for an Electron app: one window on the fixture, DevTools on its own port. */
  async function app() {
    const profile = mkdtempSync(join(tmpdir(), 'machine-app-'));
    temps.push(profile);
    const args = ['--remote-debugging-port=0'];
    const context = await chromium.launchPersistentContext(profile, { headless: true, args });
    const [page] = context.pages();
    await page.goto(url);
    const [port] = readFileSync(join(profile, 'DevToolsActivePort'), 'utf8').split('\n');
    return { context, page, devtools: `http://127.0.0.1:${port}` };
  }

  /** The captions and marks still drawn over `page`, counted through DevTools because Playwright
   * keeps them in a closed shadow root. */
  async function overlaysLeft(page: Page): Promise<number> {
    const session = await page.context().newCDPSession(page);
    const tree = await session.send('DOM.getDocument', { depth: -1, pierce: true });
    return JSON.stringify(tree).split('"x-pw-user-overlay"').length - 1;
  }

  it('leaves no caption or mark over the app when a step throws while others hold their marks', async () => {
    const root = repo();
    const { context, page, devtools } = await app();
    try {
      // Holds are stretched to 6 s: both marks are up by about 3 s, the third step throws at
      // about 4 s, and the run ends long before either held step would take its own mark down.
      const held = (title: string) =>
        `step('${title}', async () => {}, { focus: page.locator('#t') })`;
      const thrown = `step('Throw', async () => { await new Promise((done) => setTimeout(done, 1000)); throw new Error('mid-step'); })`;
      const body = `await page.goto(url);\nawait Promise.all([${held('A')}, ${held('B')}, ${thrown}]);`;
      const input = {
        root,
        flowPath: flowFile(root, 'thrown', body),
        url: devtools,
        profile: join(root, 'unused'),
        evidence: evidenceDir(root),
        devtools: true,
        pace: 4,
      };
      expect(await runFlow(input)).toMatchObject({ passed: false, error: 'mid-step' });
      expect(await overlaysLeft(page)).toBe(0);
    } finally {
      await context.close();
    }
  }, 60_000);

  it("drives and records the app's own window, then leaves the app running", async () => {
    const root = repo();
    const { context, page, devtools } = await app();
    try {
      const body = `assert.equal(url, ${JSON.stringify(`${url}/`)});\n${CLICK}`;
      const flowPath = flowFile(root, 'attach', body);
      const evidence = evidenceDir(root);
      const input = {
        root,
        flowPath,
        url: devtools,
        profile: join(root, 'unused'),
        evidence,
        devtools: true,
        pace: PACE,
      };
      expect(await runFlow(input)).toMatchObject({ flow: 'attach', passed: true });
      expect(readManifest(evidence).map(({ file }) => file)).toEqual([
        'attach.webm',
        'attach.start.png',
        'attach.step1-click-go.png',
      ]);
      expect(await page.locator('#t').textContent()).toBe('clicked');
      expect(await overlaysLeft(page)).toBe(0);
    } finally {
      await context.close();
    }
  }, 60_000);

  it('fails, naming the remedy, when the slot port is not a DevTools endpoint', async () => {
    const root = repo();
    const flowPath = flowFile(root, 'attach', CLICK);
    const input = {
      root,
      flowPath,
      url,
      profile: join(root, 'unused'),
      evidence: evidenceDir(root),
    };
    await expect(runFlow({ ...input, devtools: true })).rejects.toThrow(
      /nothing answers DevTools at .*--remote-debugging-port=\{port\}/s,
    );
  }, 60_000);
});

describe('the video frame', () => {
  it("keeps the window's own shape at the video width, with an even height", () => {
    expect(videoSize(1555, 996)).toEqual({ width: 1280, height: 820 });
    expect(videoSize(1280, 720)).toEqual(VIEWPORT);
  });

  it('falls back to the default frame for a window with no layout yet', () => {
    expect(videoSize(0, 0)).toEqual(VIEWPORT);
  });

  it('never rounds a very wide, very short window down to no height', () => {
    expect(videoSize(3000, 1)).toEqual({ width: 1280, height: 2 });
  });
});

describe('the app page among DevTools targets', () => {
  const target = (address: string) => ({ url: () => address });

  it('is the first page that is not an inspector, an extension, blank or a failed load', () => {
    const pages = [
      'devtools://devtools/x',
      'chrome-extension://y/z',
      'about:blank',
      'chrome-error://chromewebdata/',
      'file:///app/index.html',
    ];
    expect(appPage(pages.map(target))?.url()).toBe('file:///app/index.html');
    expect(appPage(pages.slice(0, 4).map(target))).toBeUndefined();
  });
});

describe('machine evidence location and provenance', () => {
  it('records only the captures still on disk, so a clear mid-run leaves no dangling entry', () => {
    const root = repo();
    const evidence = evidenceDir(root);
    mkdirSync(evidence, { recursive: true });
    writeFileSync(join(evidence, 'f-kept.png'), 'png');
    const files = [
      { file: 'f-kept.png', kind: 'screenshot' as const },
      { file: 'f-cleared.png', kind: 'screenshot' as const },
    ];
    const entries = recordFlow(evidence, 'f', files, { ...provenance(root), passed: true });
    expect(entries.map(({ file }) => file)).toEqual(['f-kept.png']);
    expect(readManifest(evidence).map(({ file }) => file)).toEqual(['f-kept.png']);
  });

  it('refuses a flow name that would have to be rewritten to name its files', async () => {
    const root = repo();
    const flow = join(root, 'checkout flow.mjs');
    writeFileSync(flow, 'export default async () => {};\n');
    await expect(capture(root, flow)).rejects.toThrow('may hold only letters, digits');
  });

  it('keeps a linked worktree its own evidence dir', () => {
    const root = repo();
    const linked = `${root}-linked`;
    temps.push(linked);
    execFileSync('git', ['worktree', 'add', '-q', '-b', 'other', linked], { cwd: root });
    expect(evidenceDir(linked)).not.toBe(evidenceDir(root));
    expect(evidenceDir(linked)).toContain(join('.git', 'worktrees'));
  });

  it('hashes the working tree, untracked files included, without touching the real index', () => {
    const root = repo();
    const before = workingTree(root);
    writeFileSync(join(root, 'new.txt'), 'x\n');
    expect(workingTree(root)).not.toBe(before);
    expect(execFileSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8' })).toBe(
      '?? new.txt\n',
    );
  });
});
