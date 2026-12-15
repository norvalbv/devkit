#!/usr/bin/env node
/**
 * devkit CLI — wire a consumer repo onto the @norvalbv/devkit shared configs +
 * gate-engine, sync agent skills, and diagnose drift.
 *
 *   devkit init [--stack <x>] [--standalone | --overlay] [--scan-root <a,b>] [--fallow] [--yes]
 *   devkit doctor [--fix]
 *   devkit review [--target <path>] [--base <ref>]
 *   devkit sync-skills [--dry-run]
 *   devkit sync-hooks [--targets <claude,cursor>] [--dry-run] [--force]
 *   devkit sync-hook-runner [--dry-run]
 *   devkit release [patch|minor|major|<x.y.z>] [--dry-run] [--yes]   (maintainer-only)
 *   devkit --version
 *   devkit --help
 *
 * TypeScript source (.mts), shipped as a prebuilt .mjs dist/ (compiled by `devkit release`).
 * Consumers install prebuilt .mjs — no build on their side.
 */
import { readFileSync } from 'node:fs';
import { crashExit, exitWhenDrained, GATE_REASON_ENV, stdoutDrained, } from '../gate-engine/deterministic/reason.mjs';
import { assertGit } from './lib/guard/require-git.mjs';
import { renderCommandHelp, renderTopLevelHelp } from './lib/help/render.mjs';
import { wantsCommandHelp } from './lib/help/wants-help.mjs';
/** devkit's own version, read from the package it ships in (always accurate). */
function devkitVersion() {
    // readFileSync + JSON.parse boundary — the shipped package.json always carries a version.
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    return pkg.version;
}
const COMMANDS = {
    init: () => import('./commands/init.mjs'),
    doctor: () => import('./commands/doctor.mjs'),
    clean: () => import('./commands/clean.mjs'),
    'sync-skills': () => import('./commands/sync/sync-skills.mjs'),
    'sync-agents': () => import('./commands/sync/sync-agents.mjs'),
    'sync-hooks': () => import('./commands/sync/sync-hooks.mjs'),
    'sync-hook-runner': () => import('./commands/sync/sync-hook-runner.mjs'),
    'sync-worktree': () => import('./commands/sync/sync-worktree.mjs'),
    release: () => import('./commands/release.mjs'),
    update: () => import('./commands/update.mjs'),
    upgrade: () => import('./commands/upgrade.mjs'),
    move: () => import('./commands/move.mjs'),
    oxc: () => import('./commands/oxc/oxc.mjs'),
    'anti-slop': () => import('./commands/oxc/anti-slop.mjs'),
    reconcile: () => import('./commands/reconcile.mjs'),
    ship: () => import('./commands/ship.mjs'),
    'pr-body': () => import('./commands/pr/pr-body.mjs'),
    'pr-evidence': () => import('./commands/pr/pr-evidence.mjs'),
    review: () => import('./commands/review.mjs'),
    'guard-branch': () => import('./commands/guard-branch.mjs'),
    'base-status': () => import('./commands/base-drift/base-status.mjs'),
    'follow-up': () => import('./commands/follow-up/follow-up.mjs'),
    machine: () => import('./commands/machine/machine.mjs'),
    'coverage-run': () => import('./commands/coverage/run.mjs'),
    'coverage-diff': () => import('./commands/coverage/diff.mjs'),
    'test-redundancy': () => import('./commands/test-redundancy/test-redundancy.mjs'),
    'test-report-run': () => import('./commands/baseline/test-report-run.mjs'),
    'baseline-status': () => import('./commands/baseline/status.mjs'),
    'ci-probe': () => import('./commands/baseline/ci-probe.mjs'),
    'prove-regression': () => import('./commands/baseline/prove-regression.mjs'),
    'subtraction-trial': () => import('./commands/baseline/subtraction-trial.mjs'),
    'ci-verdict': () => import('./commands/baseline/ci-verdict.mjs'),
};
// The subcommands that shell out to git — they get a friendly missing-git preflight (require-git).
const GIT_COMMANDS = new Set([
    'baseline-status',
    'ci-probe',
    'ci-verdict',
    'coverage-diff',
    'test-redundancy',
    'base-status',
    'prove-regression',
    'subtraction-trial',
    'ship',
    'machine',
    'pr-body',
    'pr-evidence',
    'review',
    'move',
    'release',
    'update',
    'upgrade',
    'clean',
    'doctor',
    'init',
    'sync-hook-runner',
]);
const OVERLAY_HOME_COMMANDS = new Set(['doctor', 'clean', 'upgrade', 'init']);
/**
 * Top-level help, derived from every command's `meta.summary` (single source of truth). Each meta
 * is loaded in its own try/catch so one command module that throws at import can't take the whole
 * help surface down — that command just shows a placeholder, the rest still list.
 */
async function topLevelHelp() {
    const metas = await Promise.all(Object.entries(COMMANDS).map(async ([name, load]) => {
        try {
            return (await load()).meta ?? { name, summary: '' };
        }
        catch {
            return { name, summary: '(help unavailable — module failed to load)' };
        }
    }));
    return renderTopLevelHelp(metas);
}
// Reason: flat CLI dispatch: a sequence of `if (cmd === …)` flag/alias guards routing to a command loader, near-zero nesting; high branch COUNT (version/help/help-sub/update alias/unknown/per-command --help), each trivial
// fallow-ignore-next-line complexity
async function main() {
    let cmd = process.argv[2];
    if (cmd === '--version' || cmd === '-v' || cmd === 'version') {
        console.log(devkitVersion());
        process.exit(0);
    }
    if (cmd === '--update' || cmd === '-u')
        cmd = 'update'; // alias → the update command
    // `devkit help [<cmd>]`: bare → top-level; with a command → that command's full help.
    if (cmd === 'help') {
        const sub = process.argv[3];
        if (sub && COMMANDS[sub]) {
            console.log(renderCommandHelp((await COMMANDS[sub]()).meta));
            process.exit(0);
        }
        if (sub)
            console.error(`devkit: unknown command "${sub}"\n`);
        console.log(await topLevelHelp());
        process.exit(sub ? 1 : 0);
    }
    if (!cmd || cmd === '--help' || cmd === '-h') {
        console.log(await topLevelHelp());
        process.exit(0);
    }
    const loader = COMMANDS[cmd];
    if (!loader) {
        console.error(`devkit: unknown command "${cmd}"\n`);
        console.log(await topLevelHelp());
        process.exit(1);
    }
    const cmdArgs = process.argv.slice(3);
    // Generic per-command help: every command gets `devkit <cmd> --help` for free.
    // Oxc has one extra verb level, so `devkit oxc lint --help` / `fmt --help` belong to the pinned
    // tool; bare `devkit oxc --help` still describes Devkit's wrapper.
    // sc-2485: a declared value flag's value is opaque, so `ship --body --help` is a ship, not help.
    const oxcToolHelp = cmd === 'oxc' && ['lint', 'fmt', 'format'].includes(cmdArgs[0] ?? '');
    const mod = await loader();
    const valueFlags = mod.meta.valueFlagsFor?.(cmdArgs) ?? mod.meta.valueFlags;
    if (!oxcToolHelp && wantsCommandHelp(cmdArgs, valueFlags)) {
        console.log(renderCommandHelp(mod.meta));
        process.exit(0);
    }
    if (GIT_COMMANDS.has(cmd))
        assertGit(cmd); // friendly throw on missing git → main().catch prints it
    // sc-4157: through a linked worktree's overlay links these would half-change the home's overlay.
    const cwd = OVERLAY_HOME_COMMANDS.has(cmd)
        ? (await import('./lib/husky/overlay/copied-overlay.mjs')).overlayCommandCwd(process.cwd(), cmd === 'clean')
        : process.cwd();
    const code = await mod.default(cmdArgs, cwd);
    await stdoutDrained();
    exitWhenDrained(code ?? 0);
}
main().catch((e) => {
    // Run as a gate (anti-slop), a throw is a crash, never the exit 1 that means a finding.
    if (process.env[GATE_REASON_ENV] !== undefined)
        crashExit(e);
    console.error(`devkit: ${e.message}`);
    exitWhenDrained(1);
});
