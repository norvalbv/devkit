import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { inconclusive } from './outcome.mts';
import { phaseTimes, recordEvidenceEvent } from './run.mts';

describe('phaseTimes', () => {
  it('times a lone setup phase until now', () => {
    expect(phaseTimes([{ name: 'setup', at: 1_000 }], 7_400)).toBe('setup 6s');
  });

  it('ends each phase where the next begins, the last at now, in whole seconds', () => {
    const marks = [
      { name: 'setup', at: 0 },
      { name: 'red', at: 6_200 },
      { name: 'green', at: 218_700 },
      { name: 'cleanup', at: 259_900 },
    ];
    expect(phaseTimes(marks, 260_300)).toBe('setup 6s, red 213s, green 41s, cleanup 0s');
  });
});

describe('recordEvidenceEvent', () => {
  it('clips a long detail so the row stays one atomic append beside concurrent judges', () => {
    const sink = join(mkdtempSync(join(tmpdir(), 'evidence-row-')), 'gate-events.jsonl');
    vi.stubEnv('DEVKIT_GATE_EVENTS', sink);
    vi.stubEnv('DEVKIT_SHIP_ID', 'ship-1');
    const outcome = inconclusive(
      `evidence could not be produced: ${'é'.repeat(5_000)}`,
      'a1',
      null,
    );
    const published = { outcome, tests: 2, publish: 'written' as const, verdict: null };
    const run = { pr: '42', head: 'a1', startedMs: 1_000, failed: false };
    try {
      recordEvidenceEvent(published, run, 6_400);
    } finally {
      vi.unstubAllEnvs();
    }
    const line = readFileSync(sink, 'utf8');
    expect(Buffer.byteLength(line)).toBeLessThan(2048);
    expect(JSON.parse(line)).toMatchObject({ ship_id: 'ship-1', duration_s: 5, test_files: 2 });
  });
});

describe('run.mts claims-check', () => {
  const script = join(import.meta.dirname, 'run.mts');
  const check = (body: string, config?: { prClaims: { require: boolean } }) => {
    const cwd = mkdtempSync(join(tmpdir(), 'claims-check-'));
    if (config) writeFileSync(join(cwd, 'guard.config.json'), JSON.stringify(config));
    return spawnSync(process.execPath, [script, 'claims-check', '--cwd', cwd], {
      input: body,
      encoding: 'utf8',
    });
  };

  it('passes a body without claims, and one whose claims follow the template', () => {
    expect(check('Fixes the toolbar.').status).toBe(0);
    expect(check('### C1 · The bar shows a tile\nTests: `a.test.ts` › "tile"\n').status).toBe(0);
  });

  it('refuses claims that need fixing, saying nothing was recorded', () => {
    const r = check('### C1 · `Toolbar` gains `shape`\nNot checked: none\n');
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("  - C1's heading names code");
    expect(r.stderr).toContain('Nothing was committed, pushed or recorded');
  });

  it('refuses a test name unquoted or never closed, which would match its whole file', () => {
    for (const ref of ['› renders the tile', '› "renders the tile']) {
      const r = check(`### C1 · The bar shows a tile\nTests: \`a.test.ts\` ${ref}\n`);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("C1's Tests: line names a test without a complete quoted name");
    }
  });

  it('refuses a body with no claims only when guard.config.json requires them', () => {
    const r = check('Fixes the toolbar.', { prClaims: { require: true } });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('the PR body has no claims');
  });
});

describe('run.mts claims-check with a config it cannot read', () => {
  it('requires nothing and says why, so the ship goes on to its own config checks', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'claims-check-bad-'));
    writeFileSync(join(cwd, 'guard.config.json'), '{ not json');
    const r = spawnSync(
      process.execPath,
      [join(import.meta.dirname, 'run.mts'), 'claims-check', '--cwd', cwd],
      {
        input: 'Fixes the toolbar.',
        encoding: 'utf8',
      },
    );
    expect(r.status).toBe(0);
    expect(r.stderr).toContain('ship: claims are not required, since');
  });
});
