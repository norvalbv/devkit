---
name: using-devkit
description: Use when working in a repo that has devkit installed and you are about to run a git or maintenance command — a commit was denied on a protected branch, `devkit doctor` reports drift, you need to relocate/rename source files, refresh a shared checkout after your PR merged, uninstall devkit, or update it, you need to know whether the base moved under long-running work, a brief asks for coverage of the new diff, you deferred product work and need a follow-up story, or you want the reviewer gate's findings before opening a PR because you are on a protected branch or holding work that must not be committed you need QA screenshots or video of a UI change working without colliding with other agents — and you must pick the right devkit command instead of a hand-rolled git workflow.
---

# Using devkit

This repo has **devkit** installed — a CLI that wires it onto shared configs + commit-time governance
gates and syncs agent skills. devkit ships a purpose-built command for several git/maintenance
situations. **The failure this prevents:** an agent reaches for the familiar raw-git move
(`git switch -c …`, `git pull`, `git restore`, hand-editing synced files) and either gets **blocked**
by a gate, **disturbs other agents** sharing the tree, or runs a command that **doesn't exist**
(a baseline agent guessed `devkit sync` — there is no such command). Recognize the situation, run the
devkit command.

> **Layout note:** any path below (`src/`, a branch name, …) is an example. This repo's real roots and
> protected branches live in `guard.config.json` — map each example to this repo.

## Terms you must recognize

- **Protected branch** — a branch you may not commit to directly (typically `main`/`master`; the set
  is repo config). devkit **provides** a `guard-branch` command; wired as a Claude Code PreToolUse
  hook it **denies** a `git commit` there and hands back a ready-to-run `devkit ship …`. `devkit init`
  does **not** auto-wire it — a repo opts in by registering the shim in its `.claude` settings, and
  wired that way it gates **Claude Code agents only**, not Cursor. Signal: your commit was rejected
  with a message naming a protected branch, **or** `git branch --show-current` is `main`/`master`.
- **Drift** — the repo no longer matches what devkit set up, or a synced copy under `.claude/`/`.cursor/`
  diverged from its **manifest** (`.devkit/*-manifest.json`, a sha256 per synced file). Signal: a
  `devkit doctor` line says `DRIFT` or `MISSING`.
- **Shared checkout** — one working tree that several agents / linked worktrees use **at the same
  time**. Any command that moves `HEAD` (`git switch -c`, `git checkout`, `git pull`, `git reset`)
  yanks the tree out from under the others. Signal: linked worktrees exist, or the task says parallel
  agents share this tree.

## Situation → command

| You observe (trigger) | Run | Why not the raw-git move |
|---|---|---|
| A commit was **denied on a protected branch**, or you're on `main`/`master` and need to land a change | `devkit ship <branch> "<title>" -- <paths>` | `git switch -c` + commit + push **moves the shared checkout's HEAD**, disturbing parallel agents; `ship` commits in an ephemeral worktree and opens a PR without moving HEAD |
| You want to prove ship's exact base/path brief and deterministic gates before paying for the full reviewer chain | `devkit ship <branch> "<title>" --dry-gates [--base <base>] -- <paths>` | It reuses ship's ephemeral staging, projected runtime/config/coverage, formatter, deterministic/structure/extra gates, and the deterministic comment budget gate, but creates no branch, commit, push, or PR. It also prints the guard-judge preflight, labelled informational because no judge runs, and repeats a dark judge's family move at the tail. |
| You want **reviewer findings** on ship's exact staging without committing — including when a missing decision record would block a real ship (or `SHIP_DRY_RUN=1`) before the reviewers ever run | `devkit ship <branch> "<title>" --dry-gates --with-reviewers [--base <base>] -- <paths>` | It runs the configured domain reviewers in ship's own worktree and exported env, and their PASSes land in the cache the real ship reads. The decision judge and completeness still run only at ship; every gated ship, rehearsals included, first prints the decision gate's regex smells and the remedy this repo allows as an advisory. `SHIP_DRY_RUN=1` is the other rehearsal: it runs the whole chain and keeps a local commit that the identical follow-up `devkit ship` resumes and pushes without re-running gates. |
| You want the reviewer fleet's view of the **whole branch** — every commit since the merge-base plus your dirty tree — with no ship brief yet, on a protected branch or with work that must not be committed | `devkit review [--base <ref>]` | if you already know the paths you will ship, prefer `--dry-gates --with-reviewers` (row above): it reviews ship's exact staging and the ship reuses its PASSes, which `review`'s never are. On a feature branch an ordinary `git commit` already runs the same fleet. It runs the deterministic gates, the decisions gates and the reviewers, but **not** the completeness judge (a commit gate, excluded from a range review) and not sentry; it creates no branch, commit, push or PR, and logs to `.devkit/review-runs/<run-id>.log`. It reviews `merge-base..HEAD` **plus your whole dirty tree**, where `ship` reviews only the briefed paths — so findings are a superset and some will never gate. A green review is early signal, never a ship guarantee, and `ship` re-pays every judge |
| Your long-running work may be **stale** — did `origin/<base>` move under you, and does it collide with *your* paths? | `devkit base-status [--base <branch>] [--json] [-- <paths>]` | it fetches the base — by DEFAULT every time (`--max-age-ms` is 0), because a green computed from refs of unknown age is the false confidence this command exists to prevent; pass a positive `--max-age-ms <n>` to accept refs younger than n and let sibling worktrees share one fetch. It then reports only the base-side changes overlapping the paths you name — exit 3 is DRIFT, exit 4 is *could not determine*. A hand-rolled `git log origin/<base>` answers from whatever your last fetch left behind and leaves you to intersect the file list yourself; exit 4 is deliberately not 0, because "could not determine" must never read as "clean" |
| A test **fails locally** and you are about to call it pre-existing, flaky, or "not mine" | `devkit baseline-status --file <path> --test "<name>" --json` | reverting your change and re-running proves nothing under load: a load-dependent test fails both ways. This reads the default branch's own CI run instead: `failed` = also red there, `passed` = green there, so the failure is yours or this machine's. `file-passed` is file-level only, and `unknown` is never a pass. Details: the `testing` skill |
| A **named CI run** is red — a PR's run, a run on another branch, or a run id a story cites — and you need its failing files or one test's verdict | `devkit baseline-status --run <id> [--file <path> [--test "<name>"]] --json` | `gh run download` plus reading `summary.json` by hand skips the provenance check, the passed/failed/skipped/excluded/absent/unknown file vocabulary and the named reasons for an expired artifact or a killed run. A pull_request run tests a merge commit (`testedSha`), so its failing files include any its base already had: a red file there is not proof that the PR broke it |
| A test **fails in CI but passes locally**, or a story says it is **flaky in CI** | `devkit baseline-status --history --file <path> --test "<name>"` | it reads each recent run's test-report artifact on every branch, pull requests included, and prints one row per run plus `failed X of Y`; hand-scraping `gh run view --log-failed` costs a call per run and a CI log interleaves nested test runs, so a grep cannot prove a pass |
| A **CI run is red** and you need the list of tests that failed in it | Push run on a branch: `devkit baseline-status --ref <branch> --json`, then `--file <path>` for a file's failing tests. PR run or a specific run id: `gh run download <run-id> -n test-report-summary` and read `.tests["<file>"].failed` in `summary.json` | grepping `gh run view --log-failed` misleads: the log interleaves fixture output from tests that drive reviewers and nested vitest runs, so `FAIL` matches passing tests. The artifact is uploaded on red runs too and holds only the real results. Error messages are in the `test-report` artifact (`report.json`); the artifact name follows `baselineStatus.artifact` in `guard.config.json` |
| You need to know which test files a **suite-wide change** (a vitest/runner/config flip) breaks, before any PR | `devkit ci-probe --json` (run it in the background) | a whole local suite on a shared machine is slow and its load-shaped failures need a second pass. This pushes your tracked changes to a throwaway `devkit-probe/*` branch, dispatches CI on it (no PR, no judges), and diffs CI's per-file result against the default branch's run: `new` includes files that stopped running (`lost`). Exit 2 is `unknown` (timeout, missing artifact, base still running), never "none new". Untracked files are left out until you `git add` them |
| You need to preview a hot file's real line ceiling before shipping | `guard-size preflight --base origin/<branch> -- <paths>` | It reads `.devkit/baselines/size-lines.json` from the requested base, prints current lines / effective cap / headroom, and names any stale working-tree baseline. A commit that shrinks a grandfathered file lowers its ceiling there (or deletes the file once no giant remains) and stages that change with the commit, so expect it as an extra staged path (a partial commit prints a remedy instead). The file is absent when no file is grandfathered. `devkit ship` prints the same preflight before creating its gate worktree and continues: the in-worktree size gate blocks an overrun together with the other deterministic findings, so one attempt shows them all. With the size guard selected, an agent edit that leaves a file over its ceiling is reported right after the edit, before any ship. |
| You're about to add a file and need to know whether its folder has fan-out room | `guard-fanout preflight -- <new-paths>` | It judges the tracked index plus the named paths against HEAD exactly as the commit gate would, printing each folder's count before→after, its effective ceiling (cap or grandfathered baseline) and ok/blocks — no staging, no hand-counting. Exit 1 means the commit would block: place the file in a subfolder. |
| You're about to add a file and need to know whether the folder-structure grammar admits its name and folder | `guard-structure preflight -- <paths>` | It lints each path, existing or not, with the commit gate's own grammar config and prints `ok`, `blocks` with the gate's "Allowed names = …" message, or `not judged` for a path outside every structure tree. Exit 1 means the commit would block. A Write that creates a file this preflight would reject is briefed with the same output by the placement hook, which installs with the fanout guard or the structure component (husky on). |
| The PR must target a branch **other than the one you're on** — e.g. your work is already committed on a source branch and the base is a different one | `devkit ship <branch> "<title>" --base <base-branch> -- <paths>` (branch + title FIRST — see Rules) | plain `ship` bases on this checkout's HEAD, where those paths are already identical, so it stages nothing and aborts `nothing to commit`; `--base` diffs your **working tree** against `origin/<base-branch>` and targets the PR there — no checkout, no worktree juggling |
| Your source branch contains a **large committed multi-commit change** and manually reproducing its complete path list is error-prone | `devkit ship <new-branch> "<title>" --base <base-branch> --from-branch` | this opt-in mode pins `origin/<base-branch>` and `HEAD`, proves ancestry, derives the literal committed path set, and refuses any uncommitted overlay on those paths. Explicit paths remain the default for dirty work because ownership cannot be inferred safely in a shared checkout. |
| You're in a **linked worktree, already on a branch**, and need a PR | `devkit ship <new-branch> "<title>" --base <base> -- <paths>` | you don't need — and must not create — another branch: `ship` makes the PR branch itself. An unrelated existing branch is rejected; only the exact local commit with a gate receipt from a prior post-commit failure can resume. |
| You already ran `git switch -c <branch>` and now want to ship **that same branch** — ship says it *is checked out in THIS worktree* | `git branch -m <branch> <the-name-ship-prints>`, then re-run ship **with `--base <branch-on-origin>`**. Ship prints both commands, filled in — run them verbatim | `ship` CREATES the branch, so it cannot already be checked out here. It tells you to RENAME, never to delete: a rename cannot lose a commit however the refs change under it, and it carries this worktree onto the new name without touching a file (a `git switch` can refuse when your uncommitted work collides with the base). HEAD then sits on a branch origin does not have, which is why the re-run must name `--base`. Never `git worktree remove --force` the tree you are running in. Drop the renamed branch once the PR is open |
| Ship refuses with **`base '<x>' is not on origin`** | `devkit ship <branch> "<title>" --base <branch-on-origin> -- <paths>` | the PR base defaults to the branch this checkout is on, and a provisioned worktree's scratch branch exists only locally — GitHub cannot open a PR against it. Ship now refuses **before** it pushes, so nothing is left on origin to clean up. This applies to a **new** ship only: `--pr` targets the existing PR and never needs `--base`, even from a scratch branch |
| Ship reports the branch **already exists on origin** (an open PR uses it) | `devkit ship <branch> "<title>" --pr -- <paths>` | picking a new name orphans the existing PR; `--pr` fast-forwards a new commit onto that branch instead. A path the PR branch changed since your last ship (an Update-branch merge, a review suggestion) is merged with your copy, or refused naming the commit when the same lines changed — fetch the branch and merge before re-running. Base changes only your checkout holds (a local merge of the base) are left out and named; `gh pr update-branch <branch>` brings them into the PR. Do **not** add `--base`: it turns the append into a whole-PR rewrite (the conflicted-PR row below), whose title and body must describe the entire PR |
| The work is **not ready for review** — you want a visible PR running CI, but no reviewers pinged yet | `devkit ship <branch> "<title>" --draft -- <paths>` | ship opens a **ready-for-review** PR by default, which requests review the moment it lands; `--draft` opens a draft instead. The bit is recorded with the invocation, so a gate-blocked draft ship still opens a draft under `--resume`. To make **every guard-suggested** ship in a repo a draft, set `.devkit/config.json` → `{ "ship": { "command": "devkit ship", "extraArgs": ["--draft"] } }` — the `command` key is required or `extraArgs` is ignored, and the guard drops `--draft` from its `--pr` suggestions, where it cannot apply |
| You are shipping a **layer on top of another open PR** (stacked PRs) | `devkit ship <branch> "<title>" --base <lower-pr-branch> -- <paths>` — nothing else | ship joins the new PR to the lower PR's **GitHub native stack** by default: it creates the stack when the lower PR targets the default branch, appends when it tops one, and prints `ship: stacked #N on #M`. No `gh stack link` and no extension needed. It never fails the ship: a mid-stack base, a lower PR on another non-default base, or a refusal from GitHub prints why plus the command to run by hand. Stacked PRs merge bottom-up, and merging one also merges those below it, so pass `--no-stack` (recorded for `--resume`) for a PR you want to merge on its own |
| A **draft** PR is finished and you are pushing the final commit | `devkit ship <branch> "<title>" --pr --ready -- <paths>` | one command instead of a re-push followed by a hand-run `gh pr ready`. The flip runs **last**, so a gh failure never costs the pushed commit — it names the exact `gh pr ready` to re-run. `--ready` requires `--pr` (a new ship is ready already); to go the other way, `gh pr ready --undo <branch>` |
| You need the PR's **CI verdict**, not just its URL — an end-to-end status before handing off | `devkit ship <branch> "<title>" --wait-ci -- <paths>` (add `--wait-ci-timeout <60..7200>`, default 3600) | ship otherwise returns while the checks are still pending. The wait runs **last**, after every artifact is durable, so it cannot cost the ship: it prints progress only when the tally changes plus a liveness line each minute, then one verdict line on stderr — `ship: ci-outcome=<passed\|failed\|cancelled\|no-checks\|timed-out\|unavailable\|not-run> pr=<n> …` (`not-run` when the wait was requested but could not run — a failed `--ready` flip, an unresolvable PR number, `SHIP_DRY_RUN`, or a signal that ended the wait (`reason=interrupted`, still exit 0); it always carries a `reason=`). An `unavailable` line ends with `detail=<why>` (one line, secrets redacted, at most 200 chars): gh's own error for a gh failure, naming the call that failed, or devkit's reason (e.g. the merge conflict). On `failed` it adds `attribution=<inherited-only\|new\|unknown> inherited=<n> new=<m> new-failing=<files> new-steps=<job › step> base-run=<id> base-ci=<red\|green>`: which failures the base the PR was merged onto already had, read from CI's per-file test summaries, never from logs. `new` means not failing on that base run; `unknown` names a `reason=` or an `unsure=` count. Only `inherited-only` says none of the red is yours. A still-running Actions job whose step has already failed counts as red, so the wait ends about 40s after that step rather than at job end; it adds `failed-steps=<job › step>`. A green set also needs the head's own Actions runs, since a review bot can report green on a head CI never ran on: a queued run holds the wait, a run that failed before reporting any check (`startup_failure`) is red, a conflicting PR whose head has no `pull_request` run ends `unavailable reason=merge-conflict` at once (GitHub starts no `pull_request` run on a conflicting PR; a run made before the conflict still decides), every check the base branch requires must have reported, and a head without a `pull_request` run that ran jobs passes only when the PR is mergeable, is not stacked on another open PR, and has no workflow run at all; a fully skipped run or another event's run (e.g. `push`) is not the PR's run but still holds the wait, so it stays pending and ends `timed-out`. Any red that ends the wait while a check is still running, a step-level one included, reports `attribution=unknown reason=run-in-progress`: the per-file summary is not uploaded yet, and the unfinished run may still add new failures. Grep that line; by default the verdict **never** reaches the exit code, so a red PR is not a failed ship and must not be retried with `--resume`. To branch on it in a script, add `--wait-ci-strict`: ship then exits **5** for any verdict but `passed` (`not-run` and a crashed wait included; a signal that ends the wait exits its own 129–143) — the PR is open, so 5 is never a cue to `--resume`; an exit 1 still wins. On `timed-out` the next line names the `gh pr checks` one-shot. Run a `--wait-ci` ship in the background with a tool timeout covering the gates plus the wait. Valid with `--pr` too. **Not** replayed by `--resume` — re-pass it on a retry. For a PR that is already open, use `devkit ci-verdict` (next row) rather than re-shipping; `devkit baseline-status --pr <n> [--json]` reads an open PR's checks once, without waiting, and prints the same `attribution=` fields (a pending or empty check set is `unknown`, nothing failing is `attribution=none`); for a one-off check without waiting, `gh pr checks <n> --json bucket,name,state,link` is the quiet one-shot (`gh run watch` needs a run id and redraws) |
| A PR is **already open** and its check is **red** — is the red yours or inherited from the base it merges onto? | `devkit ci-verdict <pr-number\|branch>` (add `--timeout <60..7200>`, default 900) | prints the same `ship: ci-outcome=… attribution=<inherited-only\|new\|unknown> … base-run=<id>` line `--wait-ci` does, on stdout, without pushing or taking a ship slot — `ship --pr --wait-ci` with nothing to push only says `not-run`. It compares CI's per-file test summaries of the PR run and the base run; hand-diffing `gh run view --log-failed` output compares grepped names instead. Exit 2 means no verdict (no gh, no such PR, or `reason=merge-conflict`); a red or timed-out verdict exits 0. Checks still running: run it in the background with a `--timeout` that outlasts them, since a killed wait prints nothing |
| Another ship may be **running on this machine** (parallel agents, a second session) | just run `devkit ship …`; see who is running and who is next with `devkit ship --queue` | every ship waits for a machine-wide slot, first come first served, before its first gate, and prints its queue position once. There is one slot by default; the machine owner may allow more with `~/.devkit/ship-queue/config.json` `{"slots": N}` (1..4) — never change it yourself, since too many concurrent ships exhaust memory. Do not wrap ship in a `pgrep` wait loop: it has no order, can wait on a shell that merely mentions ship, and can double-start. The slot frees itself when the ship and its process group are gone, and is handed on before `--wait-ci` polls. There is no way to skip the queue: the old `DEVKIT_SHIP_NO_QUEUE` and `DEVKIT_SHIP_QUEUE_DIR` are ignored. If a running ship looks stuck, `devkit ship --queue` names it with the `ps` command that inspects it; stop it yourself once you have checked — never delete the slot by hand while its ship lives. Every attempt prints one `attempt <id> <branch>: queued Ns · setup Ns · gates Ns · <start> → <end> · outcome=<pass or the blocked gate> · log <path>` line just above its gate digest, so queue wait never reads as gate time; find a past attempt with `grep -h '^attempt ' ~/.devkit/telemetry/logs/*.log | grep <branch>` |
| An existing PR conflicts after its base moved, and you have **already resolved it locally** | First rebase/merge the actual PR base, then `devkit ship <branch> "<title>" --pr --base <actual-pr-base> -- <paths...>` | Brief every path you changed and every old-PR path the base does not already hold identically: paths a squash-merged parent PR already landed may be omitted. devkit gates one replacement commit and rewrites only under an exact head-OID lease. It publishes the caller-prepared resolution; it does not perform the rebase or merge. The local rebase/merge is all it needs: **no** raw `git push` to the PR branch and **no** `gh pr update-branch` first — GitHub's PR base OID is a stale snapshot and is not checked. A base that moves on during gates is fine; a rewound one is refused. |
| A ship was **blocked or timed out** and you are about to re-type the command | `devkit ship --resume <branch>` — in explicit-path mode only, a fix that ADDS a file: `devkit ship --resume <branch> -- <new-path>` | every attempt that reaches the blocking preflights records its invocation (title, base, body, links, paths) — a blocked hook-source or dist-integrity preflight and every later stage included; argument, branch-identity/collision and nothing-to-commit refusals, and --dry-gates, never record, and an attempt that loses a race with a concurrent ship of the same branch runs unrecorded (it says so) — its `--resume` then replays the competing invocation; a new-ship `--resume` refused by base drift or a merge conflict, and any `--resume` refused by an unreadable `--body-file`, still adds its new paths to the record it replayed, so a bare `--resume` carries them; one refused earlier (a bad argument or path, a base it cannot verify, a branch collision) names the paths it did not keep and prints the command that re-passes them; `--resume` replays it byte-identically, so cached verdicts and a preserved landed commit still converge. Branch-source membership stays frozen; start a fresh full `--from-branch` invocation to include another committed path. Re-typing a multi-KB heredoc across 20–70 attempts is pure token burn, and one typo forfeits the landed-commit resume |
| You are on a **second or later ship attempt** of a branch and are deciding what to fix next | `devkit ship --advisories <ship-branch>` | each PASS reviewer prints only a sample of its non-blocking advisories, a different one each run. This lists every distinct advisory the branch's attempts raised, once each, with the attempts that raised it and whether the cited line is still in your working tree. Read it before the next ship rather than waiting for a later run to raise the same finding. The digest names it when earlier attempts raised advisories the current run did not show |
| The PR body is **long** and the ship may take several attempts | write it to a file once, then `devkit ship <branch> "<title>" --body-file <file> -- <paths>` | a heredoc does not survive a retry through a wrapper (its stdin reads as a silently EMPTY body). The record stores the file's CONTENT, not the file: after editing it, re-pass `--body-file <file>` on the `--resume` (a resume that would replay a stale body says so) |
| A UI change needs **QA proof** (the 📸 ui-evidence reminder fired, or you are about to drive the app to show the feature works), and other agents may be running the same app | `devkit machine up` in your worktree, then `devkit machine run <flow.mjs>`; `devkit machine down` when you are done | `up` leases this worktree its own machine: a port block (40000+10n), an app-data dir, a process group and, in light mode (the default), a headless browser profile, so you never fight another agent for port 8788, a shared Chrome or a database. The app comes from guard.config.json `"machine"` (`command`, `seed`) or `up -- <command…>`, with `{port}`/`{data}` expanded, and `up` returns once it answers HTTP. For an app with its own window on this Mac (Electron), the recipe sets `"devtools": true` and starts the app with `--remote-debugging-port={port}`: the flow's `page` is then that window and `url` its own address, and native menus and dialogs are not captured. guard.config.json may be committed, so it has no env: put an app variable in the argv (`["env", "DB={data}/app.db", "next", "dev", "-p", "{port}"]`) and keep secrets in your own environment, which the app inherits. A slot no `devkit machine` command touches for 30 minutes is freed by the next `up` on this Mac. A flow is `export default async ({ page, url, step, shot, exec }) => { … }`, written as steps a reviewer can follow: `await step('Pause the queue', async () => { …act, then assert… }, { focus: page.getByRole('button', { name: 'Resume queue' }) })`. Each step is captioned with its title, held on its result and saved as a still; `focus` is the element that proves the step, outlined in the video and the still (`mark: 'dim'` darkens the rest instead, for a step whose subject is that element's own border, ring or shadow). `claim: 'C1'` (or `['C1', 'C3']`) names the PR body's claim the step shows, so the QA capture labels its still `shows C1`; anything other than `C<n>` fails the run. Assert inside the step with `node:assert/strict` and locator waits (a throw is a failed run); a flow with no `step` fails, and each step adds about 2 seconds, so keep to the one flow that proves the change. `shot('name')` takes an extra still. `devkit ship` attaches the passing capture (the video and its stills) to the PR. If the PR is already open, put it in with `devkit machine attach <pr>`. Record once, last: finish the code and every gate fix first, then run the flow. Never record to debug: drive the app yourself until it works. `run` does nothing (exit 0) while the flow's last run passed and no file the app runs has changed since, and refuses (exit 1) to repeat a failure until the flow or the app changes. A capture older than the code its PR ships is still attached, marked as recorded before those edits: record again only when the feature itself changed. Anything on screen can end up in the PR, so seed only fake data (`devkit machine clear` deletes the captures). `devkit machine status` lists every slot on this Mac |
| The thing to QA is **not a web page in Chrome** (a Linux desktop app, a native dialog in the browser, a multi-window flow) and the recipe has no `"devtools": true`, or the repo sets `"machine": {"mode": "full"}` | `devkit machine up --full`, then `devkit machine screenshot` (Read the PNG it prints) and `devkit machine exec -- xdotool mousemove X Y click 1` / `exec -- xdotool type 'text'` to drive it; prove it with `devkit machine run <flow.mjs>` | full mode gives this worktree its own Linux desktop computer in Docker's VM: 1280x800 (screenshot pixels are click pixels), xfce, Chromium, `sudo` (install with `exec -- sudo sh -c 'apt-get update && apt-get install -y <pkg>'`), the worktree read-only at `/work`, and 127.0.0.1 on your ports reaching your app on the Mac. The first `up --full` builds the image: allow that call 10 minutes. Start an app there with `exec -d -- <app> --remote-debugging-port=9222` after `exec -- pkill chromium`; a flow's `page` is then that app, `exec([...])` returns a desktop command's output to assert on, and the video is the whole screen. `up` prints a live view URL (`DEVKIT_MACHINE_VIEW`) the human can watch. Needs Docker Desktop running. Not a security boundary: a box reaches every 127.0.0.1 port on the Mac |
| You **deferred product work** this PR must not build (a problem in code it did not touch, an item that needs an owner decision or another repo, or overflow past about 1,000 changed lines) and need a follow-up story linked to the story you are on | write the items to a file, then `devkit follow-up file --parent <story> --pr <url> < items.json` (item schema: `devkit help follow-up`) | a story hand-written with `short` lacks the validated record lines (**Follow-up of:**, **Follow-up type:**, **Stack on:**) that a Flow reads to decide which follow-up starts, the "relates to" link, and the rerun dedupe. File once the PR is open and always pass `--pr`: a builds-on follow-up filed without it can be started off `main` instead of stacked on your PR. It reads stdin, so never run it without the redirect. Needs the `short` CLI and a Shortcut parent story; if your instructions leave filing to a later step (a Flow), leave it there |
| `devkit doctor` reports **config drift** (`tsconfig.json`/husky `DRIFT`/`MISSING`) | `devkit doctor --fix` | hand-editing re-introduces the same drift on the next sync; `--fix` re-runs the recorded init idempotently |
| `devkit doctor` reports **skills/agents drift** (synced copy ≠ manifest) | `devkit sync-skills` / `devkit sync-agents` | editing `.claude/.cursor` copies by hand just re-drifts; `devkit sync` is **not a command** |
| You must **relocate or rename source files** and imports must follow | `devkit move <src...> <dest-dir>`; rename a file with `devkit move <file> <new-file.ts>`, a directory with `devkit move <dir> <new-dir> --rename` | `git mv` leaves every `import`/`vi.mock`/dynamic-import pointing at the old path; `move` rewrites them all, keeping each one relative or aliased as it was (never an alias from outside its root, so never `@/../`), and exits 1 naming any that no longer resolve. It never edits a nested repository: a move into or out of one is refused, and so is one that would leave a nested file's import dangling, naming each with the spelling it needs (`--allow-nested-dangling` moves anyway) |
| Your PR **merged** and a **shared checkout** still has the old shipped files | `devkit reconcile` (preview) then `devkit reconcile --apply` | `git pull`/`git restore` on a shared tree moves HEAD and clobbers concurrent edits; `reconcile` confirms each PR merged and restores only still-pristine files without moving HEAD |
| **Uninstall** devkit from this repo | `devkit clean` | deleting `.devkit/` + configs by hand leaves the husky block + git-ignore entries behind; `clean` reverses init for the recorded mode |
| A consumer is **behind across the board** (stale pin, drifted skills/agents/hooks, un-reconciled configs) and you want **one command** | `devkit upgrade` (add `--dry-run` to preview, `--force` to adopt consumer-authored asset collisions) | it composes the slices idempotently from `.devkit/config.json` (re-pin + `migrate` + sync skills/agents/hooks + refresh husky/guards for the *recorded* selection) and ends with `doctor`; chaining `update`+`migrate`+`sync-*`+`init` by hand is error-prone and re-adds deselected surfaces |
| devkit **itself is out of date** (just the package) | `devkit update` then `devkit migrate --apply`, or `devkit upgrade` for the full reconcile | re-pinning the dep by hand skips the config reconciliation `migrate` performs; `upgrade` does both plus the agent-surface + hook refresh |
| You're unsure of a command's **flags/behavior** | `devkit help <command>` | don't guess flags — this table routes; `help` is the source of truth |

## Rules

- **`<branch>` and `"<title>"` are positional and come BEFORE every flag.** `ship --base X <branch>
  "<title>"` binds the branch name to `--base`. A guard now rejects that outright; before it existed,
  the run died ~180 lines later inside an internal git call with `error: unknown option 'base'` —
  naming neither the ordering rule nor the arguments at fault. Five of six recorded agent sessions
  wrote the flags-first form *after* reading `devkit help ship`, so do not trust your recall here.
- **Ship CREATES the positional `<branch>`; do not create it yourself.** An unrelated local branch or
  any branch on origin is rejected. The sole local exception is an exact commit preserved by a prior
  post-commit ship failure: an identical retry verifies its ship-owned gate receipt, base, message,
  and paths; explicit mode also rebuilds the current scoped tree, while a v3 branch-source resume
  publishes its already-gated immutable commit. Already sitting on some *other* branch is fine and normal:
  ship reads file **content** from your working tree, so uncommitted work ships correctly without a
  single commit of your own.
- **Each `-- <path>` is one literal file, relative to the repo root.** Globs and git pathspec magic
  are not expanded — `'*.txt'` names the file called `*.txt` — and a directory is refused. The refusal
  names every directory and prints a command listing only the *changed* files under them; review that
  list before briefing it, since a shared checkout holds other agents' edits.
- **`--from-branch` owns only committed bytes.** It requires `--base`, accepts no explicit paths on
  the full invocation, and is unavailable with `--pr`. Rebase or merge the current remote base first;
  a divergent/ahead base, changed submodule gitlink, non-UTF-8 path, or staged/unstaged/untracked/
  ignored overlay on any derived path is a refusal. Unrelated dirty paths are deliberately ignored.
  A blocked attempt resumes with the ordinary `devkit ship --resume <branch>` form and frozen path
  membership. Before a commit lands, those paths refresh from the then-current `HEAD`, and a resume
  whose `HEAD` has committed a path outside the frozen set (a fix that adds a module) is refused
  before any gate runs: it names those paths and prints the fresh full `--from-branch` command, which
  may keep the branch name because a pre-commit block leaves no ship branch behind. After a gate
  receipt proves a commit landed, resume publishes that already-gated immutable OID instead, so later
  HEAD fixes need a new ship branch and fresh full `--from-branch` invocation. Extra resume paths are
  refused for the same reason.
- **`branch already exists` → ship to a different name; on ORIGIN → `--pr`.** Do not detach HEAD,
  delete the branch, or switch to the base branch to free the name. In a linked worktree all three
  fail (`already used by worktree at …`) and none of them is necessary.
- **`PR #N for origin/<branch> is MERGED` (or CLOSED) → ship a new PR; never re-push that branch.**
  A push onto a merged PR's branch never reaches its base, so `--pr` refuses before gates and again
  before the push. Run the two printed commands: merge `origin/<base>` into this checkout, then
  `devkit ship <new-branch> … --base <base>`.
- **`--body ""` is an explicit empty body in both modes; the flag's presence is the intent.** A new
  ship gets an empty commit and PR body and never reads stdin; a `--pr` re-ship clears the PR
  description. `--body-file` is the file's exact bytes under the same rules.
- **A `--pr` re-ship changes the existing PR description only with explicit `--body` or
  `--body-file`.** Omitting both preserves it; piped stdin remains commit-only. Use `--body ""` to
  clear the description deliberately. A body flag with no content change is refused, exit 1, "the
  PR body was NOT updated"; to change only the description run
  `devkit pr-body <branch> --body-file <file>`. A `--resume` whose commit is already pushed still
  publishes its recorded body ("published the recorded PR body"). That text is also the new commit's
  message, and completeness judges it against that commit's diff alone. So on a follow-up (no
  `--base`) describe only the new commit, or pipe a commit-scoped body on stdin to keep the whole-PR
  description.
- **Ship owns the PR body's `<!-- devkit:evidence:begin -->` … `end` block.** When
  `guard.config.json` has an `evidence` entry and the diff adds or changes tests, ship runs them on
  red (PR base plus only the PR's test files) and green (PR head) after the PR opens and writes the
  outcome there: captured, inconclusive or not-run, never "proved", and stale once the head moves.
  A changed test that imports a module the same PR adds reads `inconclusive: red failed only
  at file level …` by design, because red lacks that module: expected, not something to report or
  work around, though any other file-level failure on red still deserves a look.
  An explicit `--body` keeps the current block, a block pasted into a body is dropped, and a
  re-ship that pushes rewrites only the block. It can never fail the ship. Its advisory merge
  verdict line is left out when the PR base's `guard.config.json` (or, with none in the base tree,
  the checkout's copy) sets `"mergeVerdict": { "enabled": false }`. An inconclusive block
  names the red and green failures, and ship prints `evidence: kept the red/green logs at <path>`.
  After fixing a flaky cause, `devkit pr-evidence <pr>` re-captures it from a checkout at the PR head.
- **The block also carries a "Reviewer notes" section** (`devkit:evidence:notes`): every PASS
  reviewer advisory, even when no `evidence` entry is configured. Notes are grouped by the commit
  they were raised at, then by the file and line they cite: the newest commit's are open, earlier
  commits' are collapsed, and a note raised again moves to the newer commit. A `--pr` re-ship adds its own and keeps the earlier ones; a
  `--base` rewrite replaces them. `"review": { "prNotes": false }` in `guard.config.json` turns the
  section off. Don't re-list advisories in your own text — write only what you did about each one.
- **Change a description after ship with `devkit pr-body <n> --body-file <f>`, never `gh pr edit
  --body-file`.** gh replaces the whole body and deletes the evidence block; `pr-body` replaces your
  text, keeps the block, and makes no commit. Text below the block, such as a bot summary, is not
  carried. While a ship on this machine is still writing that PR's evidence it refuses and changes
  nothing; rerun it once ship has returned.
- **`another ship for <branch> is still running` → wait or stop that run; never force-remove it.**
  Ship reclaims the worktree and branch a KILLED ship left behind automatically, so a refusal means
  it proved the owner is alive. A leftover branch the base already contains is deleted and recreated
  too, with one `held no commit of its own` line naming the old tip. When the message says the shell is gone but the gate tree survives,
  the pid it names is the gate supervisor — reviewers are still working inside that worktree, and
  removing it corrupts the run. The remove/delete pair it prints applies only once nothing is running
  there.
- **`no devkit run record there` → that checkout is not ship's to reclaim.** Ship only removes
  worktrees it can attribute to a killed run of its own. An unattributable one — an orphan predating
  this behaviour, or a checkout that is not yours — is reported and left alone; `git worktree remove`
  never applies to a main working tree anyway. When the holder is **your own** checkout, ship says
  `is checked out in THIS worktree` and prints a `git branch -m` rename — run that, not a switch:
  moving HEAD on a shared checkout disturbs every other agent in it, and the rename frees the name
  without touching a file.
- **Detached HEAD only matters when `--base` is absent.** With `--base <b>` the PR target comes from
  the flag and HEAD is never consulted — so detaching to "free" something fixes nothing.
- **Never hand-roll a `git commit` on a protected branch.** If the branch guard is wired, it blocks it
  and returns the exact `devkit ship …` to run — run that.
- **On a shared checkout, never move HEAD** (`switch`/`checkout`/`pull`/`reset`). Use `ship` to commit
  and `reconcile` to refresh.
- **Rehearsal lanes — pick by whether you know the ship brief.** `devkit ship --dry-gates` is the
  fast deterministic preflight; add `--with-reviewers` and it also runs the domain reviewers on ship's
  exact staging, and those PASSes land in the cache the real ship reads — so when you already know
  the paths you will ship, that is the rehearsal worth paying for. `devkit review` reviews the whole
  branch range plus your dirty tree with no brief, publishing nothing, but keeps its verdicts in a
  separate checkout-external store the ship never reads. `devkit ship` is the publication step.
  Decisions and completeness run only at ship in every lane; UI evidence stays silent in both rehearsals. On a feature branch **an ordinary
  `git commit` already runs the same reviewer fleet** — so just commit. After a ship BLOCKS, use
  `--resume`, never a rehearsal: resume replays every checkpointed PASS. Both reviewer rehearsals pay
  the same fan-out as ship, so run them in the BACKGROUND too (`SHIP_COMMIT_TIMEOUT` defaults to 3600s
  and `DEVKIT_PREFLIGHT_TIMEOUT` defaults off the same knob, making `review`'s worst case 2× it).
  `review` needs the husky component installed; an overlay consumer needs a one-time
  `devkit init --overlay --review` in that checkout first; and its per-run `review trusted targets
  only` warning is expected when the target is your own repo.
- **Run `devkit ship` in the BACKGROUND** (`run_in_background`), never as a foreground tool call: the
  gate chain's worst case (AI reviewer cascades) exceeds the 10-minute foreground Bash cap, which kills
  the ship mid-gates as exit 143 with no banner. The shell output is for humans: a gate's subprocess
  (a test run) can print `guard-review: <name> — PASS` lines and stage banners identical to the real
  ones, so never read the stage from it. Read `.devkit/review-progress-<branch>.json` instead
  (`/` in the branch becomes `-`; a `--dry-gates` rehearsal writes `…-<branch>-dry-*.json`), and
  only once its mtime is newer than your launch, since a killed attempt leaves its file until the
  next gate chain starts. Present, `running` lists every reviewer this run judges (queued ones too)
  and `completed` the ones done; absent, the reviewer gate has not started or has finished — and
  with every reviewer cached it never appears, so absence is never a PASS. The outcome is the task's
  exit plus the `ship_exit=` line and the tail. A judge still in flight (completeness can take many
  minutes) prints `guard-review: still running — <lane> <elapsed> (killed in ≤<bound>) · log:
  <path>` about every 45s: a liveness hint that the gate is not hung, not evidence of its stage.
  Before polling, read the `guard-judge preflight` block near the top of the output. If it says
  `every reviewer that is not already cached will fail closed`, this attempt will fail closed at the
  reviewers: stop it now, take the move its `To ship inside this window,` line names (commit-gates
  skill, "Judge outage"), then re-run the same full `devkit ship` command in the same shell command,
  since an export does not outlive the tool call that ran it. An attempt stopped this early has
  recorded nothing, so `--resume` refuses it. If it says `Both judge CLIs are dark`, install or
  authenticate one instead. The one exception is a `--resume` whose previous attempt already printed
  every reviewer's PASS: those replay from cache, and moving the judges re-pays them. `--dry-gates`
  prints the same block without running a reviewer.
  Never pipe ship through `tail` or `head`: `tail` holds every line until ship exits, and `head`'s early exit can SIGPIPE-kill
  it. Poll the unpiped output (or `> /tmp/ship-<slug>.log 2>&1`, one file per ship) and trim when you
  read it; the heartbeat's `log:` path holds this attempt's gate chain.
- **A blocked or timed-out ship retries with `devkit ship --resume <branch>` — never re-type the
  invocation.** Reviewer PASSes checkpoint as they land, cleared decisions judgements and the
  deterministic gate prefix are cached, so a retry only pays for the unfinished work; `--resume`
  replays the recorded title/base/body/paths byte-identically, which is exactly what the caches and
  the landed-commit resume verify against. If the commit landed before a timeout surfaced, the retry
  verifies its gate receipt and publishes that preserved commit without re-running gates, provided it
  still merges cleanly into the base (otherwise it refuses, names the conflicting paths and prints the
  re-stage command); it never adopts a merely same-named or hand-made commit. In explicit-path mode, a fix that ADDS a file rides
  the retry as a trailing path (`--resume <branch> -- <new-path>`). Branch-source mode refuses extra
  resume paths because membership is frozen, and refuses a resume whose `HEAD` committed a path
  outside that set; use the fresh full `--from-branch` command it prints for a new set.
  Both the resume banner and a gate block print the briefed paths, so the input the gates judged is
  never a guess; the record itself is `jq -r '.paths[]' .devkit/ship-intent-<branch>-<hash>.json`,
  one file per branch — read the one for yours, not a glob.
  Anything absent from that brief is judged at its BASE content, because the gate worktree is cut
  from the base. Changing branch/title/base means running the full command, which re-records. If the blocked attempt
  WARNED that it could not record the invocation (the intent
  file is not gitignored — a managed .gitignore predating this feature), `--resume` will refuse: run
  `devkit doctor --fix` to restore the ignore line, then the full command once — recording resumes
  from that attempt. Do not answer a real finding with a bypass (`--no-verify`, `GUARD_NO_REVIEW`) —
  that defeats the ship. A cascade-confirmed reviewer may print `GUARD_REVIEW_SKIP=<reviewer>`; fix
  first, and use it only when the user has explicitly accepted a false positive or residual. It skips
  only the named reviewer, so every other reviewer still runs.
- **Ship-message rules — structure the message for the gates; length is yours.**
  - The **subject line** is what retrieves the governing decision Targets — make it the change's real
    intent, not a mechanical file list.
  - Author a long body **once, in a file**, and pass `--body-file` — the recorded invocation keeps
    its CONTENT for every retry. An edit to the file is not picked up by a bare `--resume`; re-pass
    `--body-file <file>` (the resume warns when the file and the recorded body differ). On a `--pr`
    follow-up (no `--base`) the file is that commit's message, so it covers only the new commit.
  - **Never reword the body between attempts.** The completeness judge keys on the exact message
    bytes: an unchanged body replays its cached PASS, a reworded one re-pays a multi-minute opus
    call — per attempt.
  - Gates read only the **first ~2KB** of the message, so put the load-bearing claims (what changed,
    why, any bypass notes) up front. The long narrative after that is for human reviewers and is
    welcome — it is recorded once and costs nothing on retries.
- **Write a new PR's body as numbered claims a reviewer who never opens the code can check.** The
  reviewer may not know the codebase, so a line like "`Toolbar` gains `shape`" tells them nothing.
  Write each change as one claim in product language, keep the code names and test paths folded
  away, and let devkit put each claim's evidence directly below it:

  ```markdown
  ## Why
  <the problem in product terms, and where this PR sits, e.g. "2 of 5 in the checkout rework">

  ## What I need from you
  <the one or two judgments you want, e.g. "check the new card on mobile; the rest is plumbing">

  ## Changes
  ### C1 · <what a user or caller can now see or do, with no code names>
  Why: <what needs it: the screen, story or later PR in the stack that uses it>
  Decide: <the call you want the reviewer to make, when there is one>
  Not checked: <what you did not verify, and why, when there is something>

  <details><summary>Code and tests</summary>

  - Code: `<Symbol>` · `<prop or flag>`
  - Tests: `<test file>` › "<test name>"
  - Shown: QA step <n>

  </details>

  ## Decisions to challenge
  - **<choice>** rather than <alternative>, because <reason>
  ```

  - Number the claims `C1`, `C2`, … and keep a claim's number across re-ships: a step tagged
    `claim: 'C2'` labels its QA still with that number.
  - Keep the `###` line to product language. Component, prop and file names go on `Code:`.
  - Give every claim at least one of `Tests:`, `Shown:` or `Not checked:`. For a change with
    nothing visible, write `Not checked: no visible change` and keep the `Tests:` line.
  - `Tests:` names the tests that fail without the change, as `` `<test file>` › "<full name or
    title>" `` (or just `` `<test file>` `` for all of it). `Shown:` is the `devkit machine run`
    step tagged `step(…, { claim: 'C1' })`.
  - Ship checks the claims before any gate: a claim whose heading has a code span, that has no
    `Tests:`, `Shown:` or `Not checked:` line, whose `Tests:` names no test, or whose number repeats
    refuses the ship (exit 1, nothing recorded); fix the body and re-run the same command.
    `devkit pr-body` checks them the same way. `"prClaims": { "require": true }` in
    `guard.config.json` also refuses a body with no claims.
  - `Shown:` is a promise ship checks: a claim with it ships only when a passing `devkit machine
    run` capture is tagged with that claim. With no capture to give, write `Not checked:` instead.
    Record once, last: finish the code and every gate fix, then run the flow, and never record to
    debug. An edit after the recording does not refuse the ship or call for another run: when a file
    the app runs changed, the claim reads **Shown on earlier code** and names up to three of those
    files. Tests, `evidence.supportPaths`, markdown and files git ignores do not count as files the
    app runs. Record again only when the feature the claim shows changed. A still or render from
    before a push made outside ship says so too.
  - Ship then writes a claims table above the first claim (one row per claim: a verdict glyph and
    what devkit found) and a region under each claim (`<!-- devkit:evidence:claim:C1:begin -->`)
    with only that claim's evidence, one verdict line per kind, its detail collapsed: how its tests
    ran on red and green (the failure messages behind **Which tests**), its before/after renders,
    and the QA stills tagged with it. A test that passed on the base too reads **Does not show the
    change**; a red/green run that did not finish reads **Not checked by devkit**, its reason said
    once in the evidence block. Don't write or edit the table or the regions: every PR-body write
    rebuilds them, and a pasted one is dropped.
  - A test can show a claim's before and after. Ship runs the PR's tests on the base (red) and on
    the head (green), each with `EVIDENCE_ARTIFACTS_DIR` naming a directory of its own; an image the
    test writes there named for its claim (`C1-<name>.png`, also jpg, webp or gif) is the before on
    red and the after on green. Ship uploads them and shows them side by side under that claim (a
    side no run wrote reads "no render from the base run"). In Vitest browser mode, pass the directory
    from vitest.config (`test: { provide: { artifacts: process.env.EVIDENCE_ARTIFACTS_DIR ?? '' } }`)
    and, when `inject('artifacts')` is set, save with
    `` await locator.screenshot({ path: `${inject('artifacts')}/C1-tile.png` }) ``. Uploads are
    public and irreversible: render fixture data only.
  - A test can write text instead, with no upload: `C2-<name>.txt` (or `.yml`) holding what the
    claim changes, such as an element's markup (`prettyDOM(el)` in a jsdom test) or its
    accessibility roles. Ship shows its base and head versions as a diff under the claim. A jsdom
    test writes it with `node:fs`; Vitest browser mode's `writeFile` cannot reach the directory.
  - `Why`, `What I need from you` and the claim headings come first because the gates read only
    the first ~2KB of the message. On a `--pr` follow-up the body is that commit's message, so
    update the claims with `devkit pr-body`.
- **Raising the gate budget: `SHIP_COMMIT_TIMEOUT` must be an EXPORTED env var** (`export
  SHIP_COMMIT_TIMEOUT=2400`, then ship). An inline `SHIP_COMMIT_TIMEOUT=2400 devkit ship …` prefix can
  be silently stripped by command-rewriting shell hooks — verify with `env | grep SHIP` if in doubt.
- **A coverage block you didn't cause is not yours to fix — `export GUARD_COVERAGE_OK=1` and re-ship.**
  If `devkit ship` fails on `guard-coverage` because the artifact is absent, or for a shortfall your
  diff didn't cause, that is the BASE branch's debt. Export the flag (`GUARD_NO_COVERAGE=1` also
  works), re-run the same ship, and note the bypass in the PR body. A shortfall your own change *did*
  cause, you fix. Two dead ends to skip: editing `"coverage": false` in `guard.config.json` **silently
  does nothing** under ship (it reads that file from the committed tree, not your working tree), and
  re-running the full coverage suite to manufacture the artifact can take tens of minutes and still
  produce nothing if the base's tests are already failing — don't idle on it.
- **Stopping a coverage run: stop your own, never match on `devkit coverage-run`.** That command
  line is identical in every worktree, so a pattern kill on it stops other sessions' runs too. Stop
  the background job you started — the only handle that exists while a package-manager-launched run
  is still queued. Otherwise, from the directory the run was started in:
  `pkill -TERM -f "reportsDirectory=$(pwd -P)/coverage/.runs/"`. No match means nothing of this
  directory's is running; do not widen the pattern. A stopped run clears the coverage artifact, so
  the gate blocks until a run completes or the bypass above is exported.
- **"Coverage of the new diff" means the lines you ADDED — measure it with `devkit coverage-diff`.**
  A whole-file percentage on a large existing file mostly measures code your change never touched,
  so 40% there can be 80%+ of what you added. Run `devkit coverage-run` first; the report names the
  uncovered added lines, which is where any extra test belongs — not padding the rest of the file.
  Shell scripts are listed apart as not measurable: name the test that runs each added shell
  branch, and confirm that reverting the edit fails it.
- **A new test must catch a failure no other test catches — check with `devkit test-redundancy`.**
  Run it after your last test edit, before you ship. `not caught` lines are planted bugs on lines
  you changed that no test failed on: add or strengthen a test there, or note why the change cannot
  matter. That is the stronger signal. `redundant` tests are a review prompt, never a deletion
  order: two tests that catch the same failures are both listed, so review each on its own, delete
  one, then run it again. Keep a test that guards data or a removal, and state that guard.
  `not judged` is never a pass.
- **Coverage gate in diff scope (`"scope": "diff"` in `guard.config.json`): run only your tests.**
  `devkit coverage-run <your test files>` takes seconds and is all the gate needs; it blocks on
  added lines that ran under none of them, and on a source file those tests never loaded. Re-run it
  after your last source edit. A full run is never required in this mode. In this mode
  `devkit coverage-diff` also prints the gate's verdict and exits 1 when the ship would block —
  read the exit code, not just the table.
- **`devkit help <command>` is the source of truth for flags.** This skill routes you to the command;
  it deliberately does not restate usage.

## When NOT to use

Ordinary work — editing files, running tests, a normal commit on your own feature branch — needs no
devkit command. This skill fires only for the git/maintenance situations above.
