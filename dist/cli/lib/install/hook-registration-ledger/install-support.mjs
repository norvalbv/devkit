import { existsSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { writeFileAtomic } from '../../atomic-write.mjs';
import { readJson } from '../../fs-helpers.mjs';
import { isTracked } from '../../git-tracked.mjs';
import { isSafeAgentAssetPath } from '../agent-asset-manifest/lifecycle.mjs';
import { LEGACY_AGENT_PROVIDERS, SUPPORTED_AGENT_PROVIDERS, } from '../agent-assets/agent-providers.mjs';
import { dataRecord } from './plain-data.mjs';
import { encodeHookRegistrationLedger, HOOK_REGISTRATION_LEDGER_REL, hookRegistrationDestination, } from './codec.mjs';
import { reconcileLegacyHookCommands } from './legacy-commands.mjs';
import { recoverProjectionHome } from './projection.mjs';
import { checkProjectedHookRegistrations, projectHookRegistrations, removeLedgerAuthorizedHookRegistrations, transferHookRegistrationScope, writeHookRegistrationLedger, } from './lifecycle.mjs';
import { HOOK_REGISTRATIONS } from './registrations.mjs';
/** The overlay anchor: the realpath of the root a run writes, so a symlinked cwd anchors the same. */
export const hookHome = (root) => realpathSync.native(root);
export const ledgerOf = (entries = []) => ({
    schemaVersion: 1,
    kind: 'agent_hook_registration_ownership',
    entries,
});
export const ownedKey = (entry) => JSON.stringify([entry.provider, entry.destinationRel, entry.registrationId]);
// Exact spellings only: devkit's one env prefix, optional bash/sh, then the script bare, as `./`, or
// under a double-quoted CLAUDE_PROJECT_DIR. Anything else (BASH_ENV=, PATH=) may run consumer code.
const retiredFallowGate = (dir) => {
    const script = String.raw `\.${dir}/hooks/fallow-gate\.sh`;
    const projectDir = String.raw `(?:\$CLAUDE_PROJECT_DIR|\$\{CLAUDE_PROJECT_DIR\})`;
    const path = String.raw `(?:(?:\./)?${script}|"${projectDir}/${script}"|"${projectDir}"/${script})`;
    return new RegExp(String.raw `^(?:FALLOW_GATE_COMMIT_ONLY=1 )?(?:(?:ba)?sh )?${path}$`);
};
const RETIRED_SCRIPT = new Map([
    ['claude', retiredFallowGate('claude')],
    ['cursor', retiredFallowGate('cursor')],
]);
const isRetired = (provider, command) => RETIRED_SCRIPT.get(provider)?.test(command) ?? false;
// Any spelling that names the provider's fallow-gate.sh. Doctor only reports these, never strips them.
const FALLOW_GATE_PATH = new Map(SUPPORTED_AGENT_PROVIDERS.map((provider) => [
    provider,
    new RegExp(String.raw `(?:^|[\s"'/=])\.${provider}/hooks/fallow-gate\.sh(?![\w.-])`),
]));
const commandOf = (entry) => String(entry?.command ?? '');
// Mirrors lifecycle.mts matcherGroup: null means the group carries no `matcher` key.
const matcherOf = (group) => Object.hasOwn(group, 'matcher') ? String(group.matcher) : null;
function entryHandlers(event, entry, flat) {
    if (flat)
        return [{ event, matcher: null, command: commandOf(entry) }];
    if (!entry || !Array.isArray(entry.hooks))
        return [];
    const matcher = matcherOf(entry);
    return entry.hooks.map((handler) => ({
        event,
        matcher,
        command: commandOf(dataRecord(handler)),
    }));
}
/** Every handler in a provider hook document, read-only. Cursor keeps a flat list per event. */
function handlersOf(document, provider) {
    return Object.entries(dataRecord(document?.hooks) ?? {}).flatMap(([event, list]) => (Array.isArray(list) ? list : []).flatMap((entry) => entryHandlers(event, dataRecord(entry), provider === 'cursor')));
}
/** Handlers naming fallow's agent gate in a spelling `isRetired` will not delete. */
export const unrecognisedFallowGates = (document, provider) => handlersOf(document, provider).filter(({ command }) => (FALLOW_GATE_PATH.get(provider)?.test(command) ?? false) && !isRetired(provider, command));
export const handlerLocation = (rel, { event, matcher }) => `${rel} ${event}${matcher ? `[${matcher}]` : ''}`;
function reclaimReason(provider, owned, event, command, sitsHere) {
    if (isRetired(provider, command))
        return 'retired';
    const ownedHere = owned.some((h) => h.event === event && h.command === command && sitsHere(h));
    return ownedHere ? 'superseded' : null;
}
/** Reclaim fallow's agent gate anywhere, whoever wrote it (devkit's staged wrapper replaces it),
 * plus what a previous devkit release wrote; `owned` stays inside the event its row names. */
export function stripReclaimedCommands(document, provider, owned = []) {
    const dropped = [];
    if (!RETIRED_SCRIPT.has(provider) && !owned.length)
        return { document, changed: false, dropped };
    const root = dataRecord(document);
    const hooks = dataRecord(root?.hooks);
    if (!root || !hooks)
        return { document, changed: false, dropped };
    const nextHooks = { ...hooks };
    let changed = false;
    for (const [event, rawList] of Object.entries(hooks)) {
        if (!Array.isArray(rawList))
            continue;
        if (provider === 'cursor') {
            const list = rawList.filter((entry) => {
                const command = String(dataRecord(entry)?.command ?? '');
                // Cursor keeps a FLAT list per event, so the event alone locates a handler.
                const reason = reclaimReason(provider, owned, event, command, () => true);
                if (reason)
                    dropped.push({ event, matcher: null, command, reason });
                return !reason;
            });
            if (list.length === rawList.length)
                continue;
            changed = true;
            if (list.length)
                nextHooks[event] = list;
            else
                delete nextHooks[event];
            continue;
        }
        const list = [];
        let eventChanged = false;
        for (const rawGroup of rawList) {
            const group = dataRecord(rawGroup);
            const handlers = Array.isArray(group?.hooks) ? group.hooks : null;
            if (!group || !handlers) {
                list.push(rawGroup);
                continue;
            }
            // Mirrors lifecycle.mts matcherGroup: null means the group carries no `matcher` key.
            const matcher = Object.hasOwn(group, 'matcher') ? String(group.matcher) : null;
            const kept = handlers.filter((entry) => {
                const command = String(dataRecord(entry)?.command ?? '');
                const reason = reclaimReason(provider, owned, event, command, (handler) => handler.matcher === null ? matcher === null : group.matcher === handler.matcher);
                if (reason)
                    dropped.push({ event, matcher, command, reason });
                return !reason;
            });
            if (kept.length === handlers.length) {
                list.push(rawGroup);
                continue;
            }
            eventChanged = true;
            const onlyScaffold = Object.keys(group).every((key) => key === 'matcher' || key === 'hooks');
            if (kept.length || !onlyScaffold)
                list.push({ ...group, hooks: kept });
        }
        if (!eventChanged)
            continue;
        changed = true;
        if (list.length)
            nextHooks[event] = list;
        else
            delete nextHooks[event];
    }
    const next = changed ? { ...root, hooks: nextHooks } : document;
    return { document: next, changed, dropped };
}
/** One line per removed handler, so a settings diff never reads as consumer data loss. */
export function reportDropped(rel, dropped, dryRun) {
    for (const handler of dropped) {
        const { command, reason } = handler;
        const where = handlerLocation(rel, handler);
        console.log(`  ${dryRun ? '[dry-run] remove' : '✓ removed'} ${where}: ${command} (${reason})`);
    }
}
export const asDropped = (entries, verb) => entries.map(({ native, ownerId }) => ({ ...native, reason: `${verb}: ${ownerId}` }));
const OTHER_SCOPE = { shared: 'overlay', overlay: 'shared' };
/** The file the OTHER scope writes, when it differs from this scope's (only Claude's do today). */
export function otherScopeFile(root, provider, scope) {
    const rel = hookRegistrationDestination(provider, OTHER_SCOPE[scope]);
    if (rel === hookRegistrationDestination(provider, scope))
        return null;
    // A missing file reads as `{}`, so only a symlinked or non-file path needs refusing here.
    if (!isSafeAgentAssetPath(root, rel, true))
        return null;
    try {
        return { rel, document: providerDocument(root, provider, rel) };
    }
    catch {
        return null; // Not the scope's file: its parse errors are the user's, never a devkit failure.
    }
}
/** Reconcile one destination, then take out devkit's ledgered registrations for `ids`. No writes. */
export function reclaimPass(root, provider, scope, ids, entries, legacyOwnedComponentIds) {
    const rel = hookRegistrationDestination(provider, scope);
    const home = hookHome(root);
    const document = providerDocument(root, provider, rel);
    // Adopt first: a pre-ledger handler is unanchored, so reconcile must see its row to re-anchor it.
    const adopted = adoptExactLegacy(entries, document, legacyOwnedComponentIds, provider, scope, home);
    const legacy = reconcileLegacyHookCommands(adopted, provider, rel, scope, home);
    const retired = stripReclaimedCommands(document, provider, legacy.stripped);
    let next = transferHookRegistrationScope(legacy.entries, provider, scope, home);
    const removed = removeLedgerAuthorizedHookRegistrations(retired.document, projectHookRegistrations(ids, [provider], scope, home), ledgerOf(next), provider, scope);
    next = release(next, [...removed.removed, ...removed.alreadyAbsent]);
    return { rel, legacy, retired, removed, entries: next };
}
/** devkit's registrations left in the file the OTHER scope writes, when it differs (a switch). */
export function otherScopePass(root, provider, scope, entries) {
    // One file for both scopes (codex, cursor) returns null: transferHookRegistrationScope covers it.
    const file = otherScopeFile(root, provider, scope);
    if (!file || !dataRecord(file.document))
        return null;
    const { rel } = file;
    // Never adopt: an unledgered identical handler in a file this scope doesn't own is the user's.
    const ids = Object.keys(HOOK_REGISTRATIONS);
    const pass = reclaimPass(root, provider, OTHER_SCOPE[scope], ids, entries);
    const changed = pass.retired.changed || pass.removed.changed;
    const retiredFound = pass.retired.dropped.some(({ reason }) => reason === 'retired');
    const superseded = pass.retired.dropped.some(({ reason }) => reason !== 'retired');
    const switched = superseded || pass.entries.length !== entries.length;
    // Drifted or blocked rows stay put (never thrown: not the scope's file), so only doctor names them.
    const stranded = pass.removed.drifted.length + pass.removed.blocked.length > 0;
    if (!changed && !switched && !stranded)
        return null;
    // Overlay must stay git-invisible, so a committed settings.json is reported, never edited.
    const repairable = !changed || scope === 'shared' || !isTracked(root, rel);
    return { ...pass, changed, switched, retiredFound, repairable, stranded };
}
export function providerDocument(root, provider, rel) {
    const path = join(root, rel);
    if (!existsSync(path))
        return provider === 'cursor' ? { version: 1 } : {};
    const document = readJson(path);
    if (document === null)
        throw new Error(`${rel} must contain a provider hook object`);
    return document;
}
export function adopt(entries, candidates) {
    const keys = new Set(entries.map(ownedKey));
    return [...entries, ...candidates.filter((candidate) => !keys.has(ownedKey(candidate)))];
}
export function release(entries, removed) {
    const keys = new Set(removed.map(ownedKey));
    return entries.filter((entry) => !keys.has(ownedKey(entry)));
}
/** Homes the document's handlers are anchored at, each proved by re-rendering a registration. */
function anchoredHomes(documentText, componentIds, provider) {
    const registrations = componentIds.flatMap((id) => Object.hasOwn(HOOK_REGISTRATIONS, id) ? HOOK_REGISTRATIONS[id] : []);
    return [...documentText.matchAll(/"command":("(?:[^"\\]|\\.)*")/g)].flatMap(([, literal]) => registrations.flatMap((registration) => recoverProjectionHome(provider, registration, String(JSON.parse(literal))) ?? []));
}
export function adoptExactLegacy(entries, document, componentIds, provider, scope, home) {
    if (!componentIds || !LEGACY_AGENT_PROVIDERS.includes(provider))
        return entries;
    // A pre-ledger install is unanchored; a lost ledger leaves an anchor, moved or not. Reconcile re-anchors.
    const homes = [
        home,
        null,
        ...anchoredHomes(JSON.stringify(document ?? {}), componentIds, provider),
    ];
    return [...new Set(homes)].reduce((adopted, anchor) => {
        const projection = projectHookRegistrations(componentIds, [provider], scope, anchor);
        const exact = checkProjectedHookRegistrations(document, projection, ledgerOf([...projection.entries]), provider, scope);
        return adopt(adopted, exact.present);
    }, entries);
}
export function skipProvider(root, provider, rel, overlay) {
    if (overlay && isTracked(root, rel)) {
        console.log(`  ! ${rel} is git-tracked — skipping (can't hide a tracked edit)`);
        return true;
    }
    if (!isSafeAgentAssetPath(root, rel, true)) {
        console.log(`  ! ${rel} is unsafe — preserving it and its ownership state`);
        return true;
    }
    return false;
}
function writeProvider(root, plan) {
    if (!isSafeAgentAssetPath(root, plan.rel, true))
        throw new Error(`refusing unsafe hook destination: ${plan.rel}`);
    const path = join(root, plan.rel);
    mkdirSync(dirname(path), { recursive: true });
    if (!isSafeAgentAssetPath(root, plan.rel, true))
        throw new Error(`refusing unsafe hook destination: ${plan.rel}`);
    writeFileAtomic(path, `${JSON.stringify(plan.document, null, 2)}\n`);
}
function noteCodex(plan, dryRun) {
    if (plan.provider === 'codex' && plan.changed)
        console.log(`  ! ${dryRun ? '[dry-run] ' : ''}.codex/hooks.json changed — review and trust it with /hooks before Codex runs it`);
}
function publishLedger(root, next, previous) {
    if (encodeHookRegistrationLedger(next) === encodeHookRegistrationLedger(previous))
        return;
    if (!next.entries.length)
        rmSync(join(root, HOOK_REGISTRATION_LEDGER_REL), { force: true });
    else
        writeHookRegistrationLedger(root, next);
}
export function publishPlan(root, plan, entries, previous, dryRun) {
    const next = ledgerOf(entries);
    if (!dryRun) {
        // Previous rows win: after a crash before the document write, the ledger still names the
        // spelling the document holds, so a re-anchored home stays recoverable.
        const intermediate = plan.changed ? ledgerOf(adopt([...previous.entries], next.entries)) : next;
        publishLedger(root, intermediate, previous);
        if (plan.changed)
            writeProvider(root, plan);
        publishLedger(root, next, intermediate);
    }
    noteCodex(plan, dryRun);
    return next;
}
