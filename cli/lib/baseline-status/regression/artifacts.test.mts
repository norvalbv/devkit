import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ARTIFACTS_ENV, artifactsDir, withArtifactsDir } from './artifacts.mts';

const saved = process.env[ARTIFACTS_ENV];
const made: string[] = [];
const evidenceDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'artifacts-'));
  made.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
  if (saved === undefined) delete process.env[ARTIFACTS_ENV];
  else process.env[ARTIFACTS_ENV] = saved;
});

describe('withArtifactsDir', () => {
  it("names the run's own new directory while it runs, then restores what was there", async () => {
    const evidence = evidenceDir();
    process.env[ARTIFACTS_ENV] = '/outer';
    const seen = await withArtifactsDir(evidence, 'red', async () => process.env[ARTIFACTS_ENV]);
    expect(seen).toBe(artifactsDir(evidence, 'red'));
    expect(existsSync(artifactsDir(evidence, 'red'))).toBe(true);
    expect(process.env[ARTIFACTS_ENV]).toBe('/outer');
  });

  it('leaves the variable unset after a run that began without it, even when the run throws', async () => {
    delete process.env[ARTIFACTS_ENV];
    const evidence = evidenceDir();
    const failing = withArtifactsDir(evidence, 'green', async () => {
      throw new Error('run failed');
    });
    await expect(failing).rejects.toThrow('run failed');
    expect(process.env[ARTIFACTS_ENV]).toBeUndefined();
  });
});
