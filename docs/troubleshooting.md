# devkit troubleshooting

Common failures and what to do. Terms in **bold** are defined in [glossary.md](glossary.md).

> **Layout note:** paths below (`src/`, `services/webapp/src`, …) are examples. Your repo's real roots
> live in `guard.config.json` — map each example to your own tree.

## `git is not installed or not on PATH`

A devkit command that needs git (init, doctor, clean, move, ship, release, update) couldn't find git.
Install git (https://git-scm.com/downloads) and re-run. devkit shells out to git for nearly everything.

## The decision gate asks me to record a decision that already exists

The smell judge reads current Targets whose Scope matches any staged file, including records in an
ignored or symlinked decision directory. Configure `decisionsDir` in `guard.config.json` if the log is
elsewhere. A record does not need to be staged or published for the judge to consider it.

Check the matches with `guard-decisions scoped-targets --files path/to/changed-file`. Missing or stale
Scope globs need a `guard-decisions rescope` correction. Targets inform the judge; a scope match alone
does not clear a new architectural choice. To check a staged change for contradictions, run
`guard-decisions check-alignment --gate`; no generated hook runs it.
Target context is size-capped with explicit omissions, separate from the diff evidence; an omitted
ruling cannot establish that the change was already decided. Editing the supplied Target context
invalidates the cached smell verdict.

## `invalid JSON: …` from `devkit doctor`

A managed config (`tsconfig.json`) has a syntax error (a trailing comma, a missing brace).
doctor now reports the parser's reason. Fix the JSON and re-run `devkit doctor`. For `guard.config.json`
specifically, the error comes from the config loader — same fix.

## I ran `devkit init` but a package in my monorepo isn't governed

devkit is git-root-aware: in a monorepo, run `init` **inside the package**, not at the repo root. The
pre-commit hook lives at the git root with a **package-scoped** block. Example:
`cd services/webapp && bunx devkit init --stack react-app`. Re-run `devkit doctor` from that package dir.

## `devkit init: another devkit init/upgrade is running in <root> (pid N)`

`devkit init` and `devkit upgrade` hold one lock per repository for their whole run. The lock sits
in the git admin dir, as `.git/devkit-init.lock` (or under the `gitdir:` a worktree's `.git` file
names), so it can never be staged. Outside git it is `.devkit/init.lock`. A second run waits about
5 seconds and then refuses, instead of overwriting the first run's component record and undoing its
installs. Monorepo packages share the one lock.

Wait for pid N to finish, then re-run. A lock left by a crashed run is removed automatically once it
is older than 60 seconds and its pid is gone. To clear one sooner, check that the pid is not running
and delete the lock path the message prints. `--dry-run` never takes the lock.

## My commit didn't run the gates (overlay mode)

In **overlay mode** a plain `git commit` (or an IDE/GUI commit) runs the **repo's own** hooks, not devkit's —
that's the **self-heal** gap. Commit via the per-clone `git ci` alias instead, or enable the opt-in global
shim with `devkit init --overlay --global-commit-gate`. The shim runs the pre-commit gates and the
completeness and sentry commit-message judges. Husky only reaches it for a hook the repo commits, so the
judges need a committed `.husky/commit-msg` (`devkit doctor` warns when one is missing). A shim an older
devkit wrote runs the pre-commit gates only until `devkit doctor --fix` refreshes it. See **overlay
self-heal** in the glossary.

**In a linked worktree** (`git worktree add`), the overlay's hooks run too: `core.hooksPath` is the
absolute path of the overlay's `.devkit/hooks`, and a commit in a worktree that lacks any of the overlay's
gate inputs projects them in first (a `✓ <worktree>: projected …` line). When that projection fails, or
devkit is not on PATH, the commit is **blocked** rather than run without gates, and the lines above it
name the fix: install devkit, add a slash-less `.git/info/exclude` line, or run `devkit doctor --fix`.
An install from before this change wrote a relative path, and under it every linked worktree ran no
hooks at all. `devkit doctor --fix` (or `devkit upgrade`) re-points it.

## `git lfs install` says `Hook already exists` (overlay mode)

The overlay owns `core.hooksPath`, and `.devkit/hooks` holds a pass-through for every git hook name, so
the repo's own hooks run even when added after install. git-lfs installs into `core.hooksPath` and
refuses to replace a hook it did not write; `git lfs track` drops that error silently, and a push then
uploads no LFS objects. Install lfs's hooks into the repo's own hook directory instead, where devkit's
pass-throughs run them: `git -c core.hooksPath=<dir> lfs install`, with `<dir>` the directory init
printed as `other git hooks pass through to <dir>` (`.git/hooks`, `.husky`, or your custom hooks
path). An lfs hook already sitting
in `.devkit/hooks` keeps working: devkit never overwrites a file it did not write, and doctor lists it.

## My commit in a worktree ran a DIFFERENT checkout's hook

Symptom: a commit made in a linked worktree is blocked by a gate that worktree's own
`.husky/pre-commit` doesn't even contain (or sails past one it does). The hook that ran belongs to
another checkout — usually the main one, on its branch, at its version.

Diagnose in one line, from the worktree:

    git config --worktree --get core.hooksPath

An **absolute** path into another checkout is the fault. Some worktree tooling writes it right after
`git worktree add`, back when husky gitignored the `.husky/_` runner and a fresh worktree genuinely
had none — borrowing the main checkout's beat having no gates at all. Once the runner is **tracked**
(`devkit sync-hook-runner`) every checkout carries its own, and the pin only shadows it.

Fix: `devkit sync-hook-runner` in that worktree. Once the checkout provably gates itself, it replaces
the exact sibling value with the repo's relative fallback (usually `.husky/_`) in one locked Git
config write; `devkit doctor` reports the state as **hooksPath owner** either way. It will not replace
an external central-hooks path, an ambiguous value, or a target Git no longer records as a sibling.

Two scopes are _not_ covered, by design. A **repo-wide** `core.hooksPath` (`git config --local`) is
reported but never replaced — it belongs to the repo, not to one checkout. And a value arriving via
`GIT_CONFIG_*`, `--global` or `--system` is invisible to `devkit doctor`, while `devkit review` reads
the fully merged value and _does_ see it — so review can fail on a hooksPath doctor calls fine.

## `devkit doctor` reports skills/agents drift

A synced copy in `.claude/` or `.cursor/` diverged from its **manifest** (or devkit's source moved ahead).
Re-run `devkit sync-skills` / `devkit sync-agents` (NOT a hand edit). `devkit doctor --fix` also repairs it.

In devkit's own repo, run these from source: `bun run devkit sync-skills`. A global or `dist/` devkit
would hash its own bundled skills into the manifests and revert every entry the checkout has moved
past, so the writers refuse it with that remedy.

## My stack was detected as `generic`

Detection is heuristic (it reads framework markers in package.json). If nothing matched, you get `generic`,
which ships **no structure preset**. Set it explicitly: `devkit init --stack react-app` (or electron/next/…).

## A pre-commit gate blocked my commit

- **fanout** — too many impl files in one folder. Split it into cohesive kebab-named subfolders (don't
  `freeze` to launder it). See the **ratchet** / **baseline** entries in the glossary, and the
  `structure-governance` skill.
- **size** — you added an `eslint-disable max-lines`; the count may only shrink. Refactor instead.
- **whitespace** — `git diff --cached --check` found trailing whitespace, a blank line at EOF or a
  conflict marker on a staged line; the message names `file:line`. Remove it. If the whitespace is
  intentional (a `.patch` file, markdown hard breaks, CRLF), exempt the path in `.gitattributes`
  (`-whitespace`, `whitespace=-blank-at-eol`, `whitespace=cr-at-eol`); a marker needs
  `conflict-marker-size`.
- **decisions / dup / clone / comments** — see each gate's message; it names the offending file and
  the fix. For `guard-comments`, see the section below.

## `guard-comments` blocked an added or modified comment paragraph

The gate is deterministic and checks two things.

**Long paragraphs block once.** A standalone JS/TS-family comment paragraph where the staged change
adds or modifies three or more non-structural text lines blocks the first time it is shown. A block
comment is one paragraph, blank ` *` lines included, and same-style single-line comments separated
only by blank lines count as one paragraph; blank lines are never counted. Each finding prints the
count it judged. One- and two-line changes, inline
comments after code, untouched comments, deletions, and pure renames pass. Shorten the comment where
possible. A paragraph that justifies a workaround means the code is wrong: fix the code. If every
line states something the code cannot, retry unchanged. The paragraph is remembered by the code
around it in `<git-common-dir>/devkit/comment-shown/` (one empty file per paragraph per 30-day
window), so rewording it does not block again, and a sighting older than 30 days no longer counts.
`devkit review` shows every finding, including ones already shown, without spending the one block.
If that directory cannot be created or written, the gate exits 4 and names the path.

**Configured references always block.** With `comments` set in `guard.config.json`, a changed
comment line citing a forbidden reference blocks on every attempt:

```json
"comments": {
  "forbiddenRefs": ["\\bsc-\\d+\\b"],
  "forbidDecisionRefs": true,
  "forbidLineAnchors": true
}
```

`forbiddenRefs` holds regular expressions, for example a private tracker's ticket ids.
`forbidDecisionRefs` matches the `decisionsDir` path and every committed decision record name that
contains a hyphen. `forbidLineAnchors` matches a `<file>.<ext>:<line>` anchor, which goes stale on
the next edit to that file: cite the function or test name instead. All three are off by default. A code-only edit beside an unchanged trailing reference
passes; rewording that comment, pasting a copy, or swapping the ticket blocks. State the fact the
reference stands for, or move the ticket to the commit message or PR body.

Exit 4 means the staged evidence was unreadable, a configured pattern does not compile, or a
configured language has no lexer adapter. It is not a rejection, so follow the printed remedy.

Each `comment_budget` telemetry event carries `policy: "show-once-v1"`, naming the rules it was
recorded under. No model judges your comments at commit time.

Older installs may still hold `.devkit/comment-firewall-receipts.json` and
`<git-common-dir>/devkit/comment-firewall-rationales.json` from the retired rationale flow. Nothing
reads them; both are safe to delete.

## The dup gate names a symbol my file doesn't define (extract refactor blocked)

**The search-code index is stale, not your code.** `guard-dup` verifies every pair against the
working tree first — a side whose indexed body is no longer on disk drops the pair and is printed as `Stale index — dropped N candidate pair(s) …`. That is a
_withheld_ finding: re-index those files (`search-code index --seed-files "<files>"`) and re-run to get
coverage back. **Never** paste the `guard-dup-allowlist add` command for such a pair — it would record a
permanent approval for a duplication that does not co-exist. A `Freshness NOT verified` line means the
index carries no `raw_code`/`id` (or its paths don't resolve here), so the pairs above it were reported
unchecked — eyeball the ranges before approving. A `Could not check N side(s) above` block names the
sides of a reported pair whose indexed body was too short or missing to compare: the stale-index block
can still happen for exactly those, so open the named file and re-index if the symbol is gone.
`GUARD_DUP_VERIFY_TREE=0` disables the check. A run that withheld anything ends with `No new
duplication among the compared files` and, under `--gate`, records one `gate_degraded` event that the
ship digest shows as unverified. In a linked or ship worktree with an `indexCommand`, the gate copies
the primary's index and refreshes the copy (`{staged-csv}` names the staged files), so an edited symbol
is re-judged; a refresh that stops short names the symbols it left unembedded. Without an
`indexCommand` an edited symbol is only dropped, and `devkit doctor` says so as `search-code refresh`
with the line to add; `devkit doctor --fix` adds it when search-code is the recorded selection and
guard.config.json has a newline right after its opening `{`; for any other layout, add the line by hand.

## `devkit doctor` reports `search-code index: DRIFT` or `MISSING`

These index-freshness findings are advisory: they keep their warning glyph but do not make doctor exit
nonzero. `DRIFT` means the owned index has file stamps behind the checkout; force-refresh the named files
with `touch <files> && search-code index --seed-files "<files>"`. The index is gitignored, so a linked
worktree has none of its own: guard-dup and doctor read the primary checkout's index instead, the same one
`devkit ship` links into its gate worktree. `MISSING` therefore means no checkout has a usable index: build
it with your indexer (in the primary checkout, for a linked worktree). Scan-time body verification remains
the gate's source of truth while the index is stale or its freshness metadata cannot be inspected.

## Commit blocked because I'm on a protected branch

Don't hand-roll a branch (that moves a shared checkout's HEAD). Use `devkit ship <branch> "<title>" -- <paths>`
— it commits onto a new branch and opens a PR **without** moving HEAD, so parallel agents stay undisturbed.

## After my PR merged, the shared checkout still has stale files

Don't `git pull` / `git restore` by hand on a shared tree. Run `devkit reconcile` (dry-run) then
`devkit reconcile --apply` — it confirms each PR is merged, restores only still-pristine files, and never
moves the shared HEAD or clobbers a concurrent edit.

## The PR's evidence block reads `inconclusive`

The block names the red and green failures it saw, up to three of each. When the run produced logs,
ship prints `evidence: kept the red/green logs at <path>` under your temp directory: `evidence.md`,
`evidence.json` and both runs' stdout and stderr. A green failure usually means the head itself fails
one of the selected tests; push a fix and the next ship re-captures. If the cause was the
environment (a flake, a missing install), re-capture the same head from a checkout at the PR head
with `devkit pr-evidence <pr>`. It replaces only an inconclusive block, and the new detail keeps the
previous outcome. Its merge verdict reads `human-review`, because no ship gate run vouches for it.

## `devkit ship` stopped at `⏱ ship: gate chain hit the …s ceiling (exit 124)`

This is **budget, not a hang** — the banner says so. The gate chain has a **hang ceiling**
(`SHIP_COMMIT_TIMEOUT`, default 3600s); hitting it usually means the first attempt ran out of budget, not
that a gate wedged. Everything earned is cached — completed reviewer verdicts (**checkpointed verdicts**),
the completeness judgement, cleared decisions judgements, and the all-green **deterministic-prefix cache**. **Re-run the same
`devkit ship` command**: only unfinished work re-runs, so the retry converges. The banner names the stage
it was mid-flight in and any reviewers missing a completion heartbeat. For more room per attempt, see
`SHIP_COMMIT_TIMEOUT` below.

## A devkit test failed with `ceiling-timeout:`

The label means setup ran out of time **before** it reached the step under test. The two
ceiling-sentinel tests in `cli/__tests__/review.test.mts` (the asset wedge and the
`preflight-verify:deps-final` wedge) set `DEVKIT_PREFLIGHT_TIMEOUT` and assert that the ceiling fires
_at the wedge_. When the wedge's marker is absent and review's own ceiling banner names an earlier
phase, the test fails with `ceiling-timeout: the 90s setup ceiling fired during <phase> before
reaching <phase>`. There are two possible causes, and the label names the likelier one:

- **Machine load** (the 1-minute loadavg exceeds `cpus=`): setup was starved of CPU.
- **A real hang in the named earlier phase** (loadavg within `cpus=`): treat it as a regression.

A failure **without** the prefix, or with the marker present, is an ordinary assertion failure.

Every `vitest run` (unit and e2e configs) also prints `devkit test load: start …` and
`devkit test load: end …` to stderr, so you can weigh any timeout-shaped failure. To confirm, re-run
the file alone: `bun run test:run -- cli/__tests__/review.test.mts`. If it still fails at normal load,
investigate the named phase. Raise the ceiling only when setup is legitimately slower; never lower
it and never serialise the file (`suite-hangs-bound-at-the-spawn-site`,
`test-deadlines-are-hang-detectors`).

## A devkit test run printed `devkit test bash: N tests need bash >= 4 and were skipped`

macOS ships bash 3.2 as `/bin/bash`. Some of devkit's shell runs differently on bash 4 and later,
which is what Linux CI uses: a `wait` interrupted by a trap, and `"${arr[@]}"` on an empty array
under `set -u`. The tests for that behaviour skip when no bash >= 4 is found, so a green local run
has not executed them. Two ways to run them:

- `brew install bash`. The tests find `/opt/homebrew/bin/bash` or `/usr/local/bin/bash` on their own.
- `bun run test:linux-bash <test file>...` runs the named files under bash 5 in a
  `node:24-bookworm` container. It needs Docker running and at least one file. Run it for the files
  that print the line, not the whole suite: a few cases need `gh` or devkit's own git repository,
  and the container has neither.

`bun run test:run:report` passes its own reporters, so this line does not appear there.

## CI `Release-only dist` failed: `this ship rewrites tracked dist, which is release-only`

This applies only in devkit's own repo. Between releases, `bun run build` rewrites tracked `dist/` files
whose sources were changed by **other** merged PRs. Those rewrites ship only with `devkit release`
(`docs/decisions/typescript-source-prebuilt-mjs.md`), so the `gate` workflow judges your PR's committed
tree and fails if it changes any tracked dist file. Whole-file mirrors such as `dist/README.md` count
too. A feature PR may only **add** dist files (new artifacts) or **delete** them.

- **Before shipping:** `devkit ship` lists rebuilt files as `release-only drift from <commit> — leave
  them out of the brief`, where `<commit>` is the PR's merge-base (on `--pr`) or the base it ships
  onto. Brief your source, plus only the **new** dist paths the preflight names.
- **A new dist artifact is missing or stale:** run `bun run build:new <dist paths>`. It writes only
  those untracked files from a fresh build and refuses tracked dist, so nothing needs restoring
  afterwards. A full `bun run build` followed by `git checkout --` can revert the new artifact too.
- **A reviewer asks for a rebuilt dist file:** leave it out anyway. A tracked dist file that lags its
  source (the CLI dispatcher missing a new command, say) is expected until the next release, and
  briefing the rebuilt file is refused here.
- **Already on the PR:** restore the listed files from the PR's merge-base, which is what CI diffs
  against (`main` may have moved its own dist since). Run
  `git checkout "$(git merge-base origin/main HEAD)" -- <listed paths>`, commit, and `devkit ship --pr`.

## A gate exited 3: the judge hit a usage limit, or its CLI is missing

Exit 3 is the **exit-3 contract** — the judge could not run, not a finding against your code. The
message names the CLI that went dark and why: absent, logged out, or a usage limit with the wait it
carries. Re-running clears none of those, and a multi-day lock outlasts any ship.

If the banner instead reads `<gate>: could not run — <error> (strict ship mode: failing closed)`, no
judge is involved: the gate itself failed (for example a git read), and a strict ship blocks rather
than proceed unjudged. Fix the named error and re-run; the judge-family moves below do not apply.

Move every judge **away from the CLI the message names**, in the shell the ship runs in.

**`codex` is dark** — move to the claude family. Set all four knobs, never a subset:

```
export GUARD_REVIEW_MODEL=sonnet GUARD_REVIEW_ESCALATION_MODEL=opus \
  GUARD_CORRECTNESS_MODEL=claude-haiku-5-5 GUARD_CORRECTNESS_CHUNK=off
unset GUARD_SENTRY_MODEL FRINK_SENTRY_MODEL
devkit ship --resume <branch>
```

**`claude` is dark** — return to the packaged codex family. Unset every judge env:

```
unset GUARD_REVIEW_MODEL FRINK_REVIEW_MODEL GUARD_REVIEW_ESCALATION_MODEL \
  GUARD_CORRECTNESS_MODEL GUARD_CORRECTNESS_CHUNK GUARD_SENTRY_MODEL FRINK_SENTRY_MODEL
```

Then check `guard.config.json`. If `review["//judgeFamily"]` is exactly this string, the text doctor
writes:

```
claude family bound by devkit doctor --fix (codex binary was unresolvable). Explicit edits and GUARD_* envs win; delete these four keys to return to package defaults.
```

then a doctor bind put the claude family there, and unsetting alone leaves it in force. Delete
that key, its `//judgeFamilyBound` record, and the four keys it names (`model`, `escalationModel`,
`correctnessModel`, `correctnessChunkLoc`) by hand, then commit the file, because a ship reads it
from the base commit.
Leave the file alone if the marker is absent or holds your own note: those keys are yours. Then
`devkit ship --resume <branch>`. This is also the way back once a codex outage clears.

**The message names both** (`` `codex` or `claude` ``) — that judge spans both families, so either may
be the dark one. Find out first with `devkit doctor` or the ship preflight, then use the matching block.

Export or unset in the shell; never prefix the command. An inline `VAR=x devkit ship` can be stripped
by a command-rewriting shell hook, exactly as with `SHIP_COMMIT_TIMEOUT` below.

- The chunk cap matters: the package default chunks correctness review at 400 LOC, and no large-diff
  bench has measured `claude-haiku-5-5` chunked, so moving three knobs runs it in an unmeasured shape.
- A sentry pin (`GUARD_SENTRY_MODEL` or `FRINK_SENTRY_MODEL`) stays where it points until cleared, which
  is why both blocks unset it. `devkit doctor --fix` refuses to bind while one pins codex, rather than
  reporting a move that left a judge behind.
- `devkit doctor --fix` writes the same four keys into `guard.config.json` — durable, but it binds
  only toward Claude, and a ship reads that file **from the base commit**, so commit it first. It
  binds only when no codex binary resolves: for a codex that is installed but usage-limited or
  logged out it is a silent no-op, so use the export. An exported env needs no commit and works
  mid-ship.
- Both routes re-judge every reviewer: a cached PASS is keyed on the model that earned it, so an
  in-flight converging ship restarts its review wave.
- Claude publishes no quota query, so nothing can warn you before its headroom runs out.

`devkit doctor` reports the same models per role, and says which env is blocking an automatic bind.

## The judge preflight said one thing and the judges did another

`devkit ship` opens with `guard-judge preflight`, an advisory reading of the codex account. Each
attempt records that reading as one `judge_preflight` row in `~/.devkit/telemetry/gate-events.jsonl`,
under the same `ship_id` as the attempt's `judge_exec` rows. The row holds what the provider
reported (`plan_type`, `credits_usable`, `reached_type`, `used_percent`, `window_mins`, `resets_at`,
`ordinary_usage_allowed`, `codex_version`) beside the state the preflight printed for each role.

To see how each payload shape turned out, join the two row types:

```
rg --no-filename '"type":"judge_(preflight|exec)"' ~/.devkit/telemetry/gate-events.jsonl | jq -rs '
  (map(select(.type == "judge_preflight")) | INDEX(.ship_id)) as $read
  | map(select(.type == "judge_exec" and .ship_id != null) | . as $call | $read[.ship_id] // empty
      | [.plan_type, .credits_usable, .reached_type,
         (first(.roles[] | select(.model == $call.model) | .state) // "no role"), $call.outcome])
  | group_by(.) | map("\(length)\t\(.[0] | map(tostring) | join("\t"))") | .[]'
```

Each line is a count, then plan, usable credits, the provider's reached type, the state the
preflight printed for that model, and what the judge call returned. A `rate-limited` or
`unavailable` state beside an `ok` outcome is a reading the provider contradicted.

An `unverified` state means the plan limit is spent and usable credits remain. The read cannot say
whether those credits will serve the call, so neither an answer nor a refusal contradicts it.
The judge call's own outcome settles it.

Two pairs are not misreads. An `ok` state followed by a refusal on an account without usable
credits is usually the shared window crossing 100% while the ship ran. An answer later than the
row's `resets_at` (epoch milliseconds) is the window clearing. `no role` marks a judge on a model the preflight did
not list. A ship id reused across attempts joins to its newest reading.

## Which deterministic gate is slow?

Each gate `guard-deterministic` spawns writes one `gate_step` row to
`~/.devkit/telemetry/gate-events.jsonl`, whether the gate is built in, an `extraGates` command, or
structure-lint. A row holds `gate`, `status` (`pass`, `fail` or `could_not_run`), `exit_code` and
`duration_ms`. A gate skipped by a cached prefix writes none; coverage re-runs on a cache hit, so it
still writes its row. To rank one repo's gates by their slowest run:

```
rg --no-filename '"type":"gate_step"' ~/.devkit/telemetry/gate-events.jsonl | jq -rs --arg repo devkit '
  map(select(.repo == $repo and .run_origin == "gate")) | group_by(.gate)
  | map({gate: .[0].gate, runs: length, max: (map(.duration_ms) | max),
         p50: (map(.duration_ms) | sort | .[length / 2 | floor])})
  | sort_by(-.max) | .[] | "\(.max)ms max\t\(.p50)ms p50\t\(.runs) runs\t\(.gate)"'
```

`run_origin == "gate"` keeps hook and ship runs and drops a hand-run `guard-deterministic`.

## `codex tool gate inactive: saw K of N commands`

A codex judge (`gpt-*` model) runs a PreToolUse hook that allows only reads: shell reads, git reads
and the reviewer's checklist script. Every call it decides is logged. This warning means the judge
ran N commands but the hook allowed only K, so some ran unchecked. The verdict stands, and the line is
recorded as a `gate_degraded` event with cause `tool-gate-inactive`.

The usual cause is a codex release that changed how it trusts or runs hooks. The hook is tested on
codex-cli 0.150.0, 0.159.3 and 0.162.1. Check `codex --version`; to use a known build, set
`GUARD_CODEX_BIN` to its path, or move the judge to a claude model. A managed codex config that
allows only managed hooks has the same effect.

A refused call is a different line: the reviewer's `denied` warning names it (for example
`Bash: bun test`), and `judge_exec` counts it in `permission_denials`. Judges review by reading;
tests run in the pre-push suite.

## A reviewer shows `PASS over an incomplete packet` (or `partial evidence`)

Each AI reviewer reads a capped diff packet. On a large diff, files past the budget are OMITTED or
TRUNCATED. The correctness reviewer is the only one that can be chunked: when its chunk cap
(`review.correctnessChunkLoc`, or `GUARD_CORRECTNESS_CHUNK`) is non-zero, its lens split is on (the
default), and the diff is over 1.5x that cap, its lenses run once per group of files, so every file
reaches one of them. The lens group carrying `writer-reader-contracts` is the exception: it needs both
sides of a cross-file contract, so it always reads the whole capped diff, and a line naming that lens
means only its packet was incomplete. With the cap at 0 (the claude family default) or the split off,
every correctness lens reads the whole capped diff.

Any reviewer's PASS on a large diff may therefore cover only part of it, so the ship digest lists that
PASS as unverified (`·`) with the files it was not shown. The review run's completion line appends
`partial evidence: N/M file(s) omitted`. The row does not block.

The judge was told to inspect the omitted files before passing, but the verdict alone cannot show that
it did. To get a full review:

- Split the change into smaller ships so each reviewer's diff fits the budget.
- Or review the named files yourself before merging.

## A `.devkit/` ship cache looks stale (gates pass when they shouldn't)

The **deterministic-prefix cache** and **checkpointed verdicts** live under `.devkit/`, keyed on the
staged-tree hash and evidence bytes. They can go stale against **gitignored** inputs a gate reads but the
key can't see (e.g. the search-code index behind `guard-dup`). Escape hatches — the first two only
discard cached _passes_, never hide a failure:

- `guard-prefix clear` — drop the cached all-green deterministic prefix (forces a full deterministic re-run).
- `guard-review clear-cache` — drop cached reviewer PASS verdicts (forces the reviewers to re-run).
- `rm .devkit/sentry-verdict-cache.json` — drop cached sentry-judge verdicts. Unlike the two above, this
  store also persists a confident **MONITOR** (a block): a byte-identical retry replays it **by design**,
  and any restage of the staged diff re-judges (the cache is diff-tier-only), so remove the file only when
  a cached block is provably stale (e.g. after rolling devkit back).

## `managed Oxlint base manifest digest is stale; refusing an incomplete baseline`

Also seen as `anti-slop capability is not fully integrated`. This is **provenance drift, not your
content**: it compares devkit's committed managed state (`.devkit/oxc/manifest.json`,
`.devkit/anti-slop/manifest.json`) against the devkit package that's actually running, and fails when
the two disagree.

- **During a `devkit ship` / `devkit ship --pr`** you shouldn't see it: the ship worktree is cut from
  the base (for `--pr`, the existing PR branch tip), so a branch that forked before a gate-infra
  change carries that change's _predecessor_ — while the gates come from the caller's linked
  `node_modules`. `prepare_gate_worktree` therefore refreshes the managed state from the running
  package and prints `↳ shipping: refreshed managed capability state …`. That refresh touches the
  **working tree only** — it is never staged and never reaches the commit, so the PR branch stays
  self-consistent for its own CI. If you instead see `↳ shipping: managed capability refresh skipped
— <reason>`, the reason names the fix (usually `devkit doctor --fix`). In devkit's own repository
  the reason is `self-host`: the worktree's gates run from its own source, so the error there is real.
  Regenerate `.devkit/oxc` and `.devkit/anti-slop` from source (`bun run devkit doctor --fix`) and
  include them in the ship.
- **On a plain commit**, your checkout's managed state lags the devkit you upgraded to. Run
  `devkit doctor --fix` and commit the refreshed `.devkit/` bytes.

When a devkit upgrade newly activates anti-slop rule IDs, it merges only those rules' current
findings into an existing `.anti-slop-baseline.json`; all older rule entries and counts remain
shrink-only. Stage the managed capability and baseline together. If the previous managed manifest or
config is missing or invalid, upgrade cannot prove which rules are newly active, leaves the baseline
unchanged, and says so; repair the managed state, then explicitly review and re-baseline if needed.
Capability repair commands preserve a pending activation marker, so a later `devkit upgrade` can
still perform the scoped merge after `init` or `doctor --fix` refreshed the managed bytes.

## `✗ deterministic gates failed: <names>`

The deterministic gates (whitespace, structure, fanout, size, dup, clone, anti-slop, comments …) run
all-and-**aggregate**: instead of failing fast on the first, they collect every failure into one report
naming each (`guard-<id>`). Fix each named gate (see **A pre-commit gate blocked my commit** above) and
re-commit. To converge without a ship round, stage the paths and run `guard-deterministic` locally.
`guard-comments(unreadable-evidence)` is not a rejection: the gate could not read the staged content.
`<gate>(timed-out:Ns)` is not a rejection either: the gate produced no exit within its deadline and
was signalled, so re-run. A gate that is legitimately that slow needs a higher `gateTimeoutMs` in
`guard.config.json`, or `export GUARD_GATE_TIMEOUT_MS=<ms>` for one run. Work the gate itself started
may still be running after the signal.
`guard-<id>(crashed)` is not one either: the gate threw before judging the diff. Act on the error
line printed under it, often a setup step it names, not on your code.
On a commit or ship, the staged fallow audit and overlay eslint/biome steps still run after a failure
here, then `✗ commit blocked before the AI gates: <names>` stops the commit with every cheap finding
above it. A slow `extraGates` entry declared `{ "cmd": …, "afterGreen": true }` runs last and only when
every other gate passed, so a red run lists it under `NOT run (an earlier gate failed)` and it runs on the
next attempt. `devkit review` runs it regardless. The decision and reviewer gates run only after all of
them pass, one finding at a time, by design.

## `✗ staged gate blocked: <gate>`

A gate the hook runs as shell blocked the commit: `fallow` (the staged audit) or
`eslint-overlay`. Its own report sits directly above the line; `guard-deterministic` does not re-run
it, so fix what that report names and re-commit. Under `devkit ship` the block also prints the
`devkit ship … --dry-gates` command that re-checks the fix on ship's exact staging.
A fallow report whose verdict reads `warn` still blocks when the staged diff introduces duplication:
extract the shared code, or mark an intended copy with `// fallow-ignore-next-line code-duplication`.

## `✗ review: failed gates: <names>`

`devkit review` runs every selected gate even after one blocks, then prints this line and exits 1.
The deterministic stage (guard-comments included) defers under `--dry-gates` too, where the line
reads `✗ dry-gates: …`. A confirmed AI finding from guard-decisions or guard-review defers only in review. A
judge outage (exit 3) or unreadable evidence (exit 4) from an AI gate still stops the run at once.
Each named gate's findings appear above the line.

To check a fix without another commit or ship, stage it and run the per-gate command the block prints
under `Re-check a fix locally` (anti-slop: `devkit anti-slop check --staged`). Under `devkit ship`, those
commands judge your checkout's index; the ship block also prints the `devkit ship … --dry-gates` invocation
that re-runs the deterministic set on ship's exact staging. A blocking overlay lint step (eslint,
fallow) and devkit's own formatter print the same invocation under `devkit ship`. No judges run after a
deterministic block.
A reviewer FAIL prints `guard-review lens <reviewer>[:<lens>]` the same way: it re-judges only that
reviewer or correctness lens on your staged index, and its PASS seeds the cache the next ship reads.

## `📸 ui-evidence:` asks for screenshots on a change with no visible effect

The reminder is advisory: this line never blocks a commit or a ship. It runs on every commit. It
fires on a staged file with a UI extension or matching `uiEvidence.paths` (tests, stories and
fixtures are excluded) with no model call. Otherwise a light judge reads the staged diff and fires
when the change could alter a rendered screen, and the line gives its one-line reason. The verdict is
cached per diff, and a judge outage or timeout (30 s) means no reminder. When nothing a user sees
changed, say so in the PR description rather than attaching screenshots. A repo with a `machine`
recipe is asked for a recording instead: `devkit machine up`, `run <flow>`, then `devkit machine
attach <pr>` once the PR is open (the reminder fires inside the ship). Record once, after the last
gate fix, not at every commit that shows the line.
To be reminded about paths
the judge misses, add their globs to `uiEvidence.paths` in `guard.config.json`; to drop the reminder
entirely, deselect the `ui-evidence` guard with `devkit init --guards <the guards you keep>`.

`devkit ship --dry-gates` runs the path rule only, so a rehearsal shows the reminder before you write
the PR body. Every ship that has a PR also leaves an unticked `📸` task item in its body, and a ship
that skipped its gates (a `--resume`, or an adopted PR) applies the path rule to its commit instead.
Devkit never ticks or removes the item; tick it yourself once the PR carries the screenshots or the
no-visible-change note.

## `bun install` fails: `no commit matching "<sha>" found for "@norvalbv/devkit"`

Also seen as `error: GET https://codeload.github.com/norvalbv/devkit/legacy.tar.gz/<sha> - 404`. Two shapes,
one fault: bun clones for a `git+ssh`/`git+https` ref and fetches a codeload tarball for the
`github:owner/repo` shorthand. Your `bun.lock` recorded a specific object for the devkit tag it resolved,
and that object is no longer reachable on the remote — the tag was re-pointed, or the history under it was
rewritten. Machines that already have it cached keep working; a fresh clone or CI does not.

Repair it with **`bun update @norvalbv/devkit`**, which re-resolves the pin from `package.json`.

- **`devkit update` will NOT fix this.** When the repo already pins the newest tag it short-circuits with
  "devkit is up to date" and changes nothing — you'll see success and stay broken.
- **`bun install --force` does not re-resolve** either; it only re-extracts.
- **Don't reach for `bun pm cache rm`.** It isn't needed, and it deletes the one local copy of the orphaned
  object — which can break a machine that was still working.
- If it somehow persists, delete the `@norvalbv/devkit` lines from `bun.lock` and re-run `bun install`.

`devkit doctor` reports this as **devkit lock** DRIFT before it bites, so you find it on a working machine
rather than in CI.

## I set `SHIP_COMMIT_TIMEOUT` but the ship still uses the default

It must be **exported**, not passed inline: `export SHIP_COMMIT_TIMEOUT=2400 && devkit ship …`, not
`SHIP_COMMIT_TIMEOUT=2400 devkit ship …`. An inline env prefix can be stripped by a command-rewriting
shell hook (a proxy that rewrites your git/devkit commands) before the gate chain reads it, so the default
silently wins. Export it in the shell the ship runs in.
