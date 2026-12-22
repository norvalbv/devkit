import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import machine, { meta } from '../commands/machine/machine.mts';
import {
  type CapturedFile,
  evidenceDir,
  provenance,
  readManifest,
  recordFlow,
} from '../lib/machine/manifest.mts';
import { sha256 } from '../lib/fs-helpers.mts';
import { VIDEO_CAP } from '../lib/ship/evidence/media.mts';

const temps: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function repo(): string {
  const root = mkdtempSync(join(tmpdir(), 'machine-command-'));
  temps.push(root);
  execFileSync('git', ['init', '-q', root]);
  return root;
}

function errors(): string[] {
  const lines: string[] = [];
  vi.spyOn(console, 'error').mockImplementation((line: string) => void lines.push(line));
  return lines;
}

describe('devkit machine', () => {
  it('prints its help and fails on an unknown or missing verb', async () => {
    const said = errors();
    expect(await machine([], repo())).toBe(1);
    expect(await machine(['start'], repo())).toBe(1);
    expect(said.join('\n')).toContain('devkit machine up');
    expect(meta.agentFacing).toBe(true);
  });

  it('tells the agent to run `up` first when this worktree has no machine', async () => {
    const said = errors();
    const root = repo();
    expect(await machine(['env'], root)).toBe(1);
    expect(await machine(['run', 'flow.mjs'], root)).toBe(1);
    expect(said.filter((line) => line.includes('run `devkit machine up` first'))).toHaveLength(2);
  });

  it('sends exec and screenshot to `up` first too, and asks exec for a command', async () => {
    const said = errors();
    const root = repo();
    expect(await machine(['exec', '--', 'xdotool', 'key', 'Return'], root)).toBe(1);
    expect(await machine(['screenshot'], root)).toBe(1);
    expect(await machine(['exec'], root)).toBe(1);
    expect(said.filter((line) => line.includes('run `devkit machine up` first'))).toHaveLength(2);
    expect(said.join('\n')).toContain('usage: devkit machine exec [-d] -- <command…>');
  });

  it('refuses full mode, before leasing a slot, when no container engine answers', async () => {
    const said = errors();
    const bin = mkdtempSync(join(tmpdir(), 'machine-no-docker-'));
    temps.push(bin);
    writeFileSync(join(bin, 'docker'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    vi.stubEnv('PATH', `${bin}:${process.env.PATH}`);
    const root = repo();
    expect(await machine(['up', '--full'], root)).toBe(1);
    writeFileSync(join(root, 'guard.config.json'), '{"machine": {"mode": "full"}}');
    expect(await machine(['up'], root)).toBe(1);
    expect(said.filter((line) => line.includes('full mode needs Docker Desktop'))).toHaveLength(2);
    expect(await machine(['env'], root)).toBe(1);
  });

  it('refuses --full on a devtools recipe, before leasing a slot', async () => {
    const said = errors();
    const root = repo();
    writeFileSync(join(root, 'guard.config.json'), '{"machine": {"devtools": true}}');
    expect(await machine(['up', '--full'], root)).toBe(1);
    expect(said.filter((line) => line.includes('"devtools" needs light mode'))).toHaveLength(1);
    expect(await machine(['env'], root)).toBe(1);
  });

  it('refuses both mode flags, or an unknown one, before leasing a slot', async () => {
    const said = errors();
    const root = repo();
    for (const args of [['--light', '--full'], ['--full=1'], ['--FULL'], ['-f']])
      expect(await machine(['up', ...args], root)).toBe(1);
    const usage = said.filter((line) => line.includes('usage: devkit machine up [--full|--light]'));
    expect(usage).toHaveLength(4);
    expect(await machine(['env'], root)).toBe(1);
  });

  it('asks for a flow file when run is given none', async () => {
    const said = errors();
    expect(await machine(['run'], repo())).toBe(1);
    expect(said.join('\n')).toContain('usage: devkit machine run <flow.mjs>');
  });

  it("deletes this worktree's captures on clear", async () => {
    errors();
    const root = repo();
    const dir = evidenceDir(root);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'manifest.json'), '{"entries": []}');
    writeFileSync(join(dir, 'flow.webm'), 'x');
    expect(await machine(['clear'], root)).toBe(0);
    expect(existsSync(join(dir, 'manifest.json'))).toBe(false);
    expect(existsSync(join(dir, 'flow.webm'))).toBe(false);
  });
});

describe('devkit machine run repeats a flow only when it could show something new', () => {
  const FLOW = "step('Open', open, { claim: 'C1' });\n";

  /** A worktree with an app file and a git-ignored flow, whose last run recorded a video and a still
   * tagged C1. This worktree has no machine, so a run that would start asks for one. */
  function ran(passed: boolean) {
    const root = realpathSync(repo());
    writeFileSync(join(root, 'app.ts'), 'v1\n');
    writeFileSync(join(root, '.git', 'info', 'exclude'), 'flow.mjs\nscratch.ts\n');
    const flow = join(root, 'flow.mjs');
    writeFileSync(flow, FLOW);
    execFileSync('git', ['add', '.'], { cwd: root });
    const who = ['-c', 'user.name=t', '-c', 'user.email=t@t'];
    execFileSync('git', [...who, 'commit', '-q', '--no-verify', '-m', 'app'], { cwd: root });
    const dir = evidenceDir(root);
    mkdirSync(dir, { recursive: true });
    for (const file of ['flow.webm', 'flow.step1-open.png']) writeFileSync(join(dir, file), file);
    const step = { number: 1, title: 'Open', claims: ['C1'] };
    const files: CapturedFile[] = [
      { file: 'flow.webm', kind: 'video' },
      { file: 'flow.step1-open.png', kind: 'screenshot', step },
    ];
    const error = passed ? undefined : 'the button never showed';
    const facts = { ...provenance(root), passed, error, script: sha256(flow) };
    recordFlow(dir, 'flow', files, facts);
    const said = errors();
    /** The exit code, and what the run said: STARTED when it went on to ask for a machine. */
    const run = async (...more: string[]) => {
      said.length = 0;
      const code = await machine(['run', flow, ...more], root);
      const text = said.join('\n');
      return text.includes('no machine for this worktree') ? STARTED : { code, text };
    };
    return { root, flow, dir, run };
  }
  const STARTED = 'started';

  it('does not repeat a pass, in one line, after edits to the flow, tests, docs or ignored files', async () => {
    const { root, flow, dir, run } = ran(true);
    writeFileSync(flow, `${FLOW}// reworded\n`);
    for (const file of ['app.test.ts', 'NOTES.md', 'scratch.ts'])
      writeFileSync(join(root, file), 'edited\n');
    expect(await run()).toEqual({
      code: 0,
      text: `devkit machine: flow "flow" already passed at ${readManifest(dir)[0].capturedAt} and nothing the app runs has changed since, so it was not run again; \`devkit ship\` attaches it, or \`devkit machine attach <pr>\` once the PR is open`,
    });
    // A flow git does not ignore is still not a file the app runs.
    writeFileSync(join(root, '.git', 'info', 'exclude'), 'scratch.ts\n');
    expect(await run()).toMatchObject({ code: 0 });
  });

  it('starts once a file the app runs changes, or is moved to where the app never runs it', async () => {
    const edited = ran(true);
    writeFileSync(join(edited.root, 'app.ts'), 'v2\n');
    expect(await edited.run()).toBe(STARTED);
    const moved = ran(true);
    renameSync(join(moved.root, 'app.ts'), join(moved.root, 'app.md'));
    expect(await moved.run()).toBe(STARTED);
  });

  it('starts a flow it has no usable pass of: another name, a lost file, a new claim, a big video', async () => {
    const { flow, dir, run } = ran(true);
    expect(await run('--name', 'other')).toBe(STARTED);
    writeFileSync(flow, FLOW.replace("'C1'", "['C1', 'C2']"));
    expect(await run()).toBe(STARTED);
    writeFileSync(flow, `${FLOW}// shorter\n`);
    expect(await run()).toMatchObject({ code: 0 });
    const [video, still] = readManifest(dir);
    const big = { ...video, bytes: VIDEO_CAP + 1 };
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ entries: [big, still] }));
    expect(await run()).toBe(STARTED);
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ entries: [video, still] }));
    rmSync(join(dir, still.file));
    expect(await run()).toBe(STARTED);
  });

  it('refuses to repeat a failure, naming its capture and error, until the flow or the app changes', async () => {
    const { root, flow, dir, run } = ran(false);
    writeFileSync(join(root, 'app.test.ts'), 'edited\n');
    const refused = await run();
    expect(refused).toMatchObject({
      code: 1,
      text: expect.stringContaining('Change the flow or the app, then run it again'),
    });
    expect(refused).toMatchObject({
      text: expect.stringContaining(
        `its capture: ${join(dir, 'flow.webm')}\n  its error: the button never showed`,
      ),
    });
    writeFileSync(flow, `${FLOW}// fixed\n`);
    expect(await run()).toBe(STARTED);
    writeFileSync(flow, FLOW);
    writeFileSync(join(root, 'app.ts'), 'v2\n');
    expect(await run()).toBe(STARTED);
  });

  it('starts afresh after clear', async () => {
    const { root, run } = ran(false);
    expect(await machine(['clear'], root)).toBe(0);
    expect(await run()).toBe(STARTED);
  });
});
