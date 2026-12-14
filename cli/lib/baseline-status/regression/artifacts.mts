// Each run's own artifacts directory: files its tests write there (a PR claim's render) are kept with
// the evidence, so ship can show a claim's before (red) beside its after (green).
import { closeSync, mkdirSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';

/** The variable a test reads for its run's directory: red's on red, green's on green. */
export const ARTIFACTS_ENV = 'EVIDENCE_ARTIFACTS_DIR';

export const artifactsDir = (evidenceDir: string, run: string): string =>
  join(evidenceDir, 'artifacts', run);

/** Run `work` with ARTIFACTS_ENV naming this run's own, freshly made directory, then restore it. */
export async function withArtifactsDir<T>(
  evidenceDir: string,
  run: string,
  work: () => Promise<T>,
): Promise<T> {
  const dir = artifactsDir(evidenceDir, run);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const before = process.env[ARTIFACTS_ENV];
  process.env[ARTIFACTS_ENV] = dir;
  try {
    return await work();
  } finally {
    if (before === undefined) delete process.env[ARTIFACTS_ENV];
    else process.env[ARTIFACTS_ENV] = before;
  }
}

/** PNG, JPEG, GIF or WebP by its own first bytes: an upload is public, so a name is not enough. */
export function isImageFile(path: string): boolean {
  const head = Buffer.alloc(12);
  const fd = openSync(path, 'r');
  try {
    readSync(fd, head, 0, head.length, 0);
  } finally {
    closeSync(fd);
  }
  const starts = (bytes: number[], at = 0) => bytes.every((byte, i) => head[at + i] === byte);
  return (
    starts([0x89, 0x50, 0x4e, 0x47]) ||
    starts([0xff, 0xd8, 0xff]) ||
    starts([0x47, 0x49, 0x46, 0x38]) ||
    (starts([0x52, 0x49, 0x46, 0x46]) && starts([0x57, 0x45, 0x42, 0x50], 8))
  );
}
