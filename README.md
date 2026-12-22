# Skipwise

Run only the CI checks a change needs, with a safe gate before merge.

An agent pushes a small change with a `Skipwise-Run:` line naming the
checks it wants. Skipwise runs just those, so the agent hears back in a
minute or two. When the agent is done, it pushes once without the line, or
adds `+full` to the line of its last commit: everything runs on the final
commit, and the one required check (the gate) turns green only after that. Nothing skipped reaches `main` untested.

Status: early (v1).

## Setup in 3 steps

1. **Add `.skipwise.json`** to your repo root, listing your checks and the
   files each one cares about ([example](examples/.skipwise.json)).
2. **Add a `plan` job** to your workflow that runs `skipwise/skipwise@v1`
   after `actions/checkout`. It sets one output per check, `true` to run or
   empty to skip, and `plan`, the decisions for the gate; list each under
   the job's `outputs:`. Each check job has `needs: plan` and
   `if: needs.plan.outputs.<check>` (or holds
   [several checks as steps](#several-checks-in-one-job)).
3. **Add a `gate` job** with `needs:` on every job, `if: always()` and two
   steps: one that writes `${{ toJSON(needs) }}` to a file, then
   `skipwise/skipwise/gate@v1` with `needs-file:` naming it (a file, since
   as an input the needs can pass Linux's 128 KB limit on one value when a
   run has thousands of items). It
   turns red if any job it needs failed or was cancelled (naming the failed
   step), if a check the plan ran was skipped or has no result, or if the
   run was quick; green otherwise. It works the same on
   Dependabot and fork runs, so it needs no `if:` of its own. Make it the
   one required check if your GitHub plan allows it.

[`examples/workflow.yml`](examples/workflow.yml) is the whole setup, ready
to copy. No server, no token, no GitHub App (the optional
[reuse of earlier passes](#reuse-earlier-passes-optional) reads GitHub with
the job's own token).

- **A missing output line fails the plan job**, with the line to add
  (`build: ${{ steps.skipwise.outputs.build }}`): without it, `build` would
  be skipped for good. When the workflow file can't be read (such as a plan
  job in a called workflow), this is a warning instead.
- **When the plan job fails** (a missing output line, no `.skipwise.json`,
  or an error), every check job skips and the gate, which needs `plan`,
  turns red. A config Skipwise can read but finds invalid runs every check
  it names.
- **A check job that also needs another check job** keeps running when
  that one skips only with a status function:
  `if: ${{ !cancelled() && !failure() && needs.plan.outputs.test }}`.

### Permissions

The job's `GITHUB_TOKEN` is all Skipwise uses. With GitHub's restricted
default (`contents: read`), add only what the features you use need;
setting `permissions:` on a job replaces the defaults, so list
`contents: read` too.

| Job              | Needs                                                                                                                                                                                                                                                                                                     |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `plan`           | `contents: read`; with `reusePassed`: `actions: write` (cancel older runs), `pull-requests: read`; for the dashboard's live view: `id-token: write`                                                                                                                                                       |
| `gate`           | `actions: read` (name the failed step, wait for [kept work](#keep-work-when-the-agent-pushes-again)); `actions: write` with [`+full`](#full-run-on-request-optional) or [`retryOnce`](#retry-a-failed-job-once-optional); `id-token: write` and `contents: read` for the [dashboard](#dashboard-optional) |
| a check job      | nothing (the items step too); `actions: write` and `contents: read` with the [stop step](#stop-early-optional)                                                                                                                                                                                            |
| `skipwise-after` | `actions: write`, `contents: read`, `pull-requests: read` (in the example)                                                                                                                                                                                                                                |

Without `actions: read` the gate still decides from `needs`; it only can't
name the failed step, or confirm that a check without a job of its own (a
step) ran, which is a warning instead.

## Tell your agents

Paste this into your `CLAUDE.md`, `AGENTS.md` or Cursor rules (also in
[`examples/AGENTS.md`](examples/AGENTS.md)), with your own check names:

````markdown
## CI with Skipwise

- While you work, end every commit message with a `Skipwise-Run:` line
  naming the checks from `.skipwise.json` the whole pull request still needs
  on its quick run (only the latest commit's line counts). Leave out any
  check you already ran locally on what you changed; CI doesn't need to
  repeat it. Separate names with commas or spaces, and use only names from
  `.skipwise.json`: any other name is ignored with a warning. For example:

  ```text
  fix the retry delay in the upload handler

  Skipwise-Run: test,lint
  ```

- To pick a setting the repo allows under `vars` in `.skipwise.json`, add
  `key=value` to the line (`Skipwise-Run: test runner=big`); a key or value
  it doesn't allow is ignored with a warning.

- When your last commit should be the final one, add `+full` to its line
  (`Skipwise-Run: test,lint +full`): if that quick run passes, Skipwise
  starts the full run on the same commit by itself, with no extra push.
  Otherwise, when you are done, push one commit without the line (an empty
  commit is fine: `git commit --allow-empty -m "run every check"`). Every
  check then runs on the final commit, and the `gate` check must be green
  before merging. After a quick run the gate stays red.

- Wait for the `gate` check; its result is the answer, and its text names
  what failed. A run marked cancelled after a failure was stopped early by
  Skipwise, not by a person.
````

## Config

Put `.skipwise.json` in the repo root. It lists your checks and the files
each one cares about:

```json
{
  "checks": {
    "style": { "paths": ["src/**/*.ts", "*.md"] },
    "types": { "paths": ["src/**/*.ts"] },
    "security": { "always": true },
    "test": { "paths": ["src/**"], "needs": ["types"] }
  }
}
```

- `paths`: file patterns (globs). A check runs when a changed file matches one.
  `*` and `**` also match names starting with a dot.
- `always: true`: the check runs on every push.
- `needs` (optional): checks this one depends on. When a check runs, every
  check it needs runs too, and theirs in turn. Order the jobs yourself with
  `needs:` in the workflow; Skipwise only decides run or skip.
- `items` (optional): split the check into items, one per matching folder
  ([split a check into items](#split-a-check-into-items)).
- Every check needs `paths`, `items` or `always: true`. Any other key makes
  every check run. A config Skipwise cannot read fails the plan job.
- Check names are letters, digits, `_` and `-` (they are output names), and
  `plan` is taken; any other name fails the plan job.

### Rule files

A change to a rule file runs every check (an item check, only its
[changed items](#split-a-check-into-items)), because it can change how CI
runs:

- `.skipwise.json` and anything under `.github/actions/`.
- The workflow file that runs Skipwise (read from `GITHUB_WORKFLOW_REF`),
  and every local workflow it calls with `uses: ./.github/workflows/...`,
  in turn.
- `ruleFiles` (optional): more file patterns (globs) to treat as rule files,
  for example another workflow or a script your checks run:

  ```json
  {
    "ruleFiles": [".github/workflows/release.yml", "scripts/ci/**"],
    "checks": { "docs": { "paths": ["docs/**"] } }
  }
  ```

Other workflow files (a nightly batch job, a release job) are not rule
files. When the workflow that runs Skipwise can't be found or read, every
file under `.github/workflows/` is a rule file. Anything but a list of
patterns in `ruleFiles` makes the config invalid, and every check runs.

### Skip on the final run too (optional)

By default the final run (no `Skipwise-Run:` line) runs every check. Add
`"skipOnFinal": true` next to `checks` and the final run of a pull request
also skips checks whose `paths` match no changed file,
with a reason, like a quick run:

```json
{
  "skipOnFinal": true,
  "checks": { "docs": { "paths": ["docs/**"] } }
}
```

- `always` checks and `needs` still run, and the hint is still ignored.
- A change to a [rule file](#rule-files), or a run that cannot compare the whole change (any push, the merge queue,
  any error) still runs everything.
- The gate can still turn green on this run.
- Any value other than `true` or `false` makes the config invalid, and every
  check runs.

**Risk:** the final run is your safety net for a wrong `paths` list. With
`skipOnFinal`, a check whose `paths` miss a file it really depends on is
skipped at merge time too, and broken code can reach `main`. Turn it on
only when you trust your `paths`.

### Reuse earlier passes (optional)

Add `"reusePassed": true` next to `checks` and a pull request run skips a
check that already passed on an earlier commit of the same pull request when
none of its `paths` changed since. For example: a full run fails only on
`test`, the agent fixes one test file and pushes; `test` reruns, and the
checks that passed are skipped with a reason like
`passed on abc1234, no matching files changed since`.

```json
{
  "reusePassed": true,
  "checks": { "test": { "paths": ["test/**"] } }
}
```

- It works on quick and final runs of pull requests, with or without
  `skipOnFinal`. The gate can still turn green on a final run that reused
  passes.
- Only results from the same pull request count, and only the newest real
  result of each check: a later fail is never skipped over.
- The files compared are the whole tested trees: the merge commit the
  earlier run tested against this run's merge commit.
- Everything runs as without it when the base branch moved since, the
  earlier commit is gone from the pull request (force push), a
  [rule file](#rule-files) changed, the earlier commit can't be fetched, or GitHub can't be read in 10 seconds.
- `always` checks always run, and when a check reruns, the checks it `needs`
  rerun too.
- The `Skipwise-Run:` line can't make a reused check rerun; push a change to
  one of its files, or turn the setting off.
- A check is reused only from a job named like it (the same rule as the
  dashboard's job times), from matrix jobs GitHub names
  `<check> (...)`, like `test (node 22, linux)`, or, with neither, from the
  steps named like it ([several checks in one job](#several-checks-in-one-job));
  those count only when every one of them passed in that run. The plan job is found under its `name:`
  from the workflow file (or its id when it has none); a `name:` with an
  expression means nothing is reused.
- Any value other than `true` or `false` makes the config invalid, and every
  check runs.

**Permissions:** the plan job reads earlier runs, their jobs and the plan
job's log with the run's own token, which never leaves your CI, and cancels
older runs (see below). Give it:

```yaml
plan:
  permissions: { contents: read, actions: write, pull-requests: read }
```

Each plan run on a pull request prints one line to its log,
`Skipwise-Tested:` with the pull request number, the merge commit it tested
and the checks it ran; later runs read it. It prints whether or not the
setting is on.

**Risk:** like `skipOnFinal`, it trusts your `paths`. A check whose `paths`
miss a file it really depends on is not rerun when that file changes.

#### Keep work when the agent pushes again

With `reusePassed`, a new push doesn't restart a check whose files it
didn't touch. For example: a 15-minute `test` matrix is running in run 11
when the agent pushes a docs fix. Run 12 runs `docs`, skips `test` with
`running in run 11 on abc1234, no matching files changed since`, and its
gate waits for run 11's `test`.

- **Remove `cancel-in-progress`** from the workflow's `concurrency:` (or
  the whole block). Skipwise's plan job cancels older runs of the pull
  request itself, keeping only the ones still running a check it takes.
- **The gate waits** with `skipwise/skipwise/gate@v1` (see
  [`examples/workflow.yml`](examples/workflow.yml)). It reads the older
  run's jobs every 30 seconds and turns green only when every job of the
  check, matrix ones included, passed there and this run is a full run. A
  fail there is a fail here; a cancel says to re-run all jobs. It needs
  `actions: read` and a `timeout-minutes` that covers your longest check. It
  can run on a small or separate runner label, so it doesn't take a slot
  from heavy jobs (`ubuntu-slim` stops jobs at 15 minutes).
- **Same rule as reuse:** only runs of the same pull request, the same base,
  no rule file changed. A check run as a step is waited for the same way,
  by its step.
- **Jobs of the older run whose files changed keep running** to the end;
  GitHub cancels whole runs, not single jobs. The stop step cancels nothing
  once a newer push exists, so it can't kill a check the newer run waits on.

### Several checks in one job

A job can run several checks as steps, sharing one checkout and install.
Name each step like its check, give it its own `if:`, and run the job when
any of its checks is on:

```yaml
style:
  needs: plan
  if: needs.plan.outputs.format || needs.plan.outputs.tests
  steps:
    # ...checkout and install
    - name: format
      if: needs.plan.outputs.format
      run: npm run format:check
    - name: tests
      if: ${{ !cancelled() && needs.plan.outputs.tests }}
      run: npm test
```

- **Each check counts on its own.** Reuse, keep work, the gate's waits and
  the dashboard read the step named like the check, so a passed `format`
  is skipped next time while a failed `tests` reruns. A skipped or
  cancelled step has no result, so its check runs again. `!cancelled() &&`
  runs a step after an earlier one failed, so its check still gets a
  result.
- **The rule:** a check with no job named like it (or `<check> (...)` for a
  matrix) is the step named exactly like it; steps with that name in two
  different jobs leave the dashboard without its time.
- **A job re-runs whole.** GitHub can't re-run a single step, so the stop
  step, retry and "Re-run failed jobs" run every step of the job again.
- The job still starts and installs whenever one of its steps runs, so a
  check that should save the most time is best as its own job.

### Split a check into items

A big check that tests many apps or components can run per item: only the
items a change touched run, each one passed is reused on its own, and a
matrix spreads them over runners. Name the folders in `items`:

```json
{
  "checks": {
    "ui": {
      "items": ["components/*"],
      "paths": ["package-lock.json", "shared/**"],
      "perJob": 4
    }
  }
}
```

- **`items`:** folder patterns (globs). Each folder in the checkout that
  matches one and holds a tracked file is one item; a change under it runs
  that item, and only a change under it or in `paths` ever does.
- **`paths`** (optional with `items`): shared inputs. A change to one runs
  every item.
- **`perJob`** (optional, default 1): how many items one matrix job runs
  (more when the items would need over 256 jobs).

The check's output is then the items to run, as a JSON list of groups
(`["components/a components/b", "components/c"]`), or empty when none
runs. Feed it to the matrix and run each group with the items step:

```yaml
ui:
  needs: plan
  if: needs.plan.outputs.ui
  strategy:
    fail-fast: false
    matrix:
      items: ${{ fromJSON(needs.plan.outputs.ui) }}
  runs-on: ubuntu-latest
  steps:
    - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
    - run: npm ci
    - uses: skipwise/skipwise/items@v1
      with:
        items: ${{ matrix.items }}
        run: npm test --prefix "$ITEM"
```

`run` runs once per item, in bash from the workspace, with the item's folder
in `ITEM`. It keeps going after a failed item, so every item of the group
gets a result, and the step fails when one failed. When a command checks
the whole group at once (build these four, then test them), use
`run-group` instead: it runs once with the items in `ITEMS`, separated by
spaces, and may write a line `<item> passed` or `<item> failed` per item to
the file at `$SKIPWISE_RESULTS`. An item it leaves out takes the command's
result.

```yaml
- uses: skipwise/skipwise/items@v1
  with:
    items: ${{ matrix.items }}
    run-group: ./scripts/check-group.sh $ITEMS
```

- **Each item counts on its own.** The step logs each item's result as soon
  as it ends (no artifact, no cache, no permission). With
  [`reusePassed`](#reuse-earlier-passes-optional), an item that passed
  earlier in the pull request is skipped while nothing under it or in
  `paths` changed, even when another item of its job failed; a newer fail
  of it is never skipped over. With
  [keep work](#keep-work-when-the-agent-pushes-again), an item an older run
  is still testing is waited for, item by item.
- **The gate checks every item.** It reads the step's lines and names each
  item that failed (`ui: components/b failed.`) or has no result (a job
  cancelled before it, or no items step), red; an item taken from an older
  run must have passed there.
- **Only changed items run, on every run.** An item runs when a file under
  its folder changed, or a shared path (then every item). That holds for a
  quick run, the final run, `+full`, a rule file change and a planner
  error alike, so a repo with thousands of items never runs them all
  because its workflow changed. The changes are the pull request's (vs its
  base), or the push's (`before..after`), on the default branch too, where
  a push that touches no item runs none. The hint names the check, not
  items; a check that needs an item check needs only its changed items.
  Items that passed earlier are still reused, and the gate still checks
  every item that runs.
- **Unsure = every item.** When Skipwise can't tell what changed (a new
  branch, `merge_group`, `workflow_dispatch`, a diff git can't read), every
  item runs, and the summary says why.
- **At most 256 jobs.** GitHub runs up to 256 jobs from one matrix, so when
  `perJob` would need more, the groups grow (1,200 items at `perJob` 4 run
  as 240 jobs of 5) and the summary says so.
- **A job re-runs whole.** [Retry](#retry-a-failed-job-once-optional) and
  "Re-run failed jobs" run every item of the failed job again; the
  [stop step](#stop-early-optional) after the items step stops the run as
  for any job, and items that finished before keep their result.
- **The plan job fails** when an item check matches no folder, or a folder
  name has a space or comma (it would break the matrix value). A failed
  plan job keeps the gate red.
- `fail-fast: false` keeps one failed job from cancelling the others, so
  each item gets its result.

### Choose a runner (or any setting) from the hint

Declare the settings an agent may pick under `vars`, each with a default
and the other values it allows:

```json
{
  "checks": { "test": { "paths": ["src/**"] } },
  "vars": {
    "runner": { "default": "ubuntu-latest", "allow": ["big", "gpu"] }
  }
}
```

Each var is an output of the plan job: list it under the job's `outputs:`
like a check (`runner: ${{ steps.skipwise.outputs.runner }}`) and use it
anywhere an expression goes:

```yaml
test:
  needs: plan
  if: needs.plan.outputs.test
  runs-on: ${{ needs.plan.outputs.runner }}
```

An agent picks a value with a `key=value` word on its line:
`Skipwise-Run: test runner=big`. It works for any setting (`shards=4`,
`browser=firefox`), not only runners.

- **Only declared keys, only allowed values.** The allow list is read from
  `.skipwise.json` on the base side: the pull request's base branch, or the
  default branch for a push. So a pull request cannot widen its own list.
  Any other word, or a value not allowed, is ignored with a warning naming
  it, and the var keeps its default.
- **Without a word, the default.** A final run uses the defaults, except the
  [`+full`](#full-run-on-request-optional) re-run, which keeps the line's
  vars (same commit).
- Var names follow the check name rule and can't be a check name; values
  have no spaces, commas or `=`. A declared var with no output line fails the
  plan job, like a check.

## The action

`action.yml` runs inside your CI on the runner's own Node 24, with no build
step and no token (except to reuse earlier passes).

1. **Stage.** `quick` when the head commit message has a `Skipwise-Run:`
   line and the run is for a pull request (draft or not) or a push to a
   branch other than the default one. `final` (every check runs, or only
   skips by paths on a pull request with `skipOnFinal`) for everything
   else: no line, a push to the default branch, `merge_group`,
   and any other event. Draft status does not matter.
2. **Changed files.** `git diff` of the pull request's merge commit against
   its base, or the push's before and after. It fetches only the commits it
   needs, with the credentials `actions/checkout` left behind.
3. **Hint.** The last `Skipwise-Run: style,types` line in the head commit
   message; names are split by commas, spaces or both. `+full` is not a
   name: it asks for the [full run on request](#full-run-on-request-optional). A name that is not a
   check is ignored, with a warning in the job summary and the log; when no
   known name is left, the line acts like an empty `Skipwise-Run:` line
   (skip by paths only). `key=value` words pick [vars](#choose-a-runner-or-any-setting-from-the-hint).
4. **Answer.** One output per check (`true` to run, empty to skip; an
   [item check](#split-a-check-into-items) gets its groups to run), one per
   var (its value), `plan` (the
   decisions as one line of JSON, for the gate), and a table in the job
   summary with every check, run or skip, and the reason. The gate stays
   red after a quick run, so it turns green only after a final run that
   passed.

A first push of a new branch, a force push it cannot compare, an invalid
config or an error while planning: every check runs. No config, or a crash
of the step: the plan job fails, so every check skips and the gate is red.

Two things to keep in your workflow:

- **Limit `push` to the default branch**, as the example does. A push run on
  a side branch can be quick, and its `gate` would sit on the same commit as
  the pull request's `gate`.
- **Re-running a quick run doesn't pass the gate.** The head commit's message
  still has the line, so it is quick again. Push a commit without the line
  for a final run, or use [`+full`](#full-run-on-request-optional), whose
  re-run is the final run.

The `plan` output holds the stage and the decisions. It holds the reasons as
the summary shows them, so changed file names (such as `src/a.ts changed`)
and the `Skipwise-Run:` names as written. It stays inside your workflow;
the gate reads it from `needs`, and the dashboard report sends only fixed
reasons and check names from it.

## Full run on request (optional)

An agent that knows its last commit is the final one adds `+full` to the
line, `Skipwise-Run: test,lint +full` (or `Skipwise-Run: +full`). That run
is quick as usual. When it passes, Skipwise starts the full run on the same
commit by itself: no empty commit, no extra push.

1. **The quick run passes.** Its gate stays red and says it started the
   full run. It starts the helper workflow `skipwise-after.yml` on the
   default branch with this run's id.
2. **The helper re-runs it.** It waits for the quick run to end, then
   re-runs it with the job's token: same pull request, same merge commit.
3. **The re-run is the full run.** Its plan sees `+full` on attempt 2 and
   runs every check (with `skipOnFinal`, skips by paths; with
   `reusePassed`, reuses what attempt 1 passed). Its gate replaces the red
   one on the pull request and decides as on any full run.

Setup, once:

- **Copy [`examples/skipwise-after.yml`](examples/skipwise-after.yml)** to
  `.github/workflows/` and merge it to the default branch (GitHub only
  starts a workflow it knows, and a pull request can't change it there).
- **Give the gate job `permissions: { actions: write }`** (it was
  `actions: read`), to start the helper.

Safe by design:

- **Once per commit.** The helper re-runs only attempt 1 of a run, and the
  re-run's gate never starts it again.
- **Never on stale code.** Nothing starts when a check failed or was
  cancelled, when the run was cancelled, when the pull request is closed,
  or when it has a newer commit (that commit's own run decides).
- **Without `+full` nothing changes**; re-running a quick run by hand stays
  quick. A failed start (no helper, no `actions: write`, or a fork's pull
  request, whose token can't) says why in the gate, which stays red: push
  once without the line, as before.
- The stop step treats the re-run as the full run too, so it stops early
  there only with `stopOnFinal`.

## Stop early (optional)

On a quick run the agent only wants to know whether its change works. When
one check fails, the rest of the run has nothing to add, so it can stop
there. Add this as the last step of a check job, and give that job these
permissions:

```yaml
test:
  needs: plan
  if: needs.plan.outputs.test
  permissions: { actions: write, contents: read }
  steps:
    - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
    - run: npm test
    - if: ${{ failure() }}
      uses: skipwise/skipwise/stop@v1
```

- **Quick runs only, by default.** The step works out the stage the same
  way the plan job does, from the event and the head commit message (one
  GitHub API read, no git). On a quick run it cancels the rest of this
  workflow run. On a final run it does nothing and says so in the log, so a
  full run always finishes and you see every failure before merge.
- **Full runs too, with `"stopOnFinal": true`** next to `checks`. Every
  run, pushes to `main` and the merge queue included, stops after the first
  failed job, so a slow check doesn't keep a runner busy on a run that is
  already red. You see the first failure, not all of them. In a matrix, one
  failed leg cancels the other legs too. Any value other than `true` or
  `false` makes the config invalid, and every check runs.
- **No inputs.** It needs `actions/checkout` earlier in the job (it reads
  `.skipwise.json`) and the job's token with `actions: write` (to cancel)
  and `contents: read` (to read the head commit). Setting `permissions:` on
  a job replaces the defaults, so list both.
- **Never breaks CI.** When it can't tell the stage, can't read
  `.skipwise.json`, or GitHub says no, it cancels nothing, writes a warning
  in the log and the job summary, and the step still passes. A missing
  permission gets a warning with the exact `permissions:` line to add.
- **The gate goes red, and still runs.** Jobs that were running end as
  cancelled, and jobs that had not started are skipped. The `gate` job has
  `if: always()`, so it still runs, sees the failed and cancelled jobs, and
  turns red, which is right: the change failed. The job holding the failed
  step also ends as cancelled, so the gate step (with `if: always()`, as in
  the example) names it, as an error and in the job summary:
  `test failed at step Run npm test`. The gate step still sends the
  dashboard report. Make `gate` the only required
  check, since a cancelled check would otherwise block the pull request on
  its own.

## Retry a failed job once (optional)

A job can fail by chance: a lost runner, a network error, a flaky test.
Re-running the whole run repeats every job. Add `"retryOnce": true` next to
`checks` and Skipwise re-runs only the jobs that failed, once:

```json
{
  "retryOnce": true,
  "checks": { "test": { "paths": ["src/**"] } }
}
```

For example: `test` fails at `Run npm test`, and the stop step cancels
`style`. The gate sees the failed step and starts the helper; when the run
ends, the helper re-runs `test`, `style` and the gate
as attempt 2 of the same run; `plan` and the jobs that passed keep their
results. `test` passes, and the gate on the pull request turns green.

- **Visible, not hidden.** The helper's job summary says what failed and
  that it is retrying. The gate of attempt 2 says
  `test failed at step Run npm test on the attempt before and passed on this one (attempt 2)`,
  or, still red, `test failed twice at step Run npm test`. The dashboard
  report sends the run's attempt.
- **Only when a step really failed**, in a job other than the gate, or
  GitHub failed the job itself (a lost runner, a timeout), also when the
  stop step then cancelled the run: the gate still runs (`if: always()`),
  sees it and starts the retry. Not retried: a run someone cancelled, a
  quick run that is red only at the gate, and a run whose plan job or gate
  job was lost or cancelled (the gate starts the retry).
- **Once.** A run with a failed check on an earlier attempt is never
  retried again. A `+full` re-run that fails still gets its one retry.
- **Never on stale code.** Nothing is retried when the branch has a newer
  commit, or for a fork's pull request. That also holds with
  [keep work](#keep-work-when-the-agent-pushes-again): when an older run
  fails after a newer push, the newer run's gate reports the fail.
- **With the stop step**, the cancelled jobs are re-run too, so the whole
  quick or full run gets its answer.
- Any value other than `true` or `false` makes the config invalid, and
  every check runs (and nothing is retried).

Setup, once: copy [`examples/skipwise-after.yml`](examples/skipwise-after.yml)
to `.github/workflows/` and merge it to the default branch (the same helper
as [`+full`](#full-run-on-request-optional)), and give the gate job
`permissions: { actions: write }` to start it. The gate starts the helper
(input `mode: retry`) only when a check failed and `retryOnce` is on, so a
passing run starts no helper run. GitHub can re-run failed jobs only once a
run has ended, so the helper waits for it. Its step,
`skipwise/skipwise/retry@v1`, reads the run's jobs and `.skipwise.json` at
its head commit and asks for the re-run with the job's token
(`permissions: { actions: write, contents: read }`, already in the
example). Keep the gate step's default name (`Run skipwise/skipwise/gate@...`):
the gate and the helper tell the gate job apart by it.

## Dashboard (optional)

The gate step can send each run to the Skipwise dashboard, to show which
checks ran or skipped and the time saved. It is off unless the gate job may
ask GitHub for an OIDC token.

To connect a repo, install the Skipwise GitHub App on it; there is no key or
id to paste. Then add `id-token: write` to the gate job's permissions:

```yaml
gate:
  permissions: { actions: write, contents: read, id-token: write }
```

- **When:** after the gate decides, red runs too. A run without an OIDC
  token (Dependabot's, a fork's, or a gate job without `id-token: write`)
  sends nothing and says so in one plain log line; the gate decides as
  usual, so it needs no `if:` for those runs.
- **What is sent:** the run's id, attempt, event, ref and
  head commit SHA, the stage, the hint's names that are checks, and per
  check its decision, a fixed reason (such as "files changed") and its
  job's result and start and end times, and the job graph: job names and
  which job waits for which. A check whose name is over 100 characters is
  left out.
- **What never is:** file names, code, commit messages or tokens. The job
  times come from the GitHub API with the run's own token, which stays in
  your CI; the dashboard checks a short-lived GitHub OIDC token instead,
  which also tells it the repo. Repos without the app are turned away.
- **Where:** the `endpoint` input, `https://skipwise.dev` by default. The
  OIDC token is always made for skipwise.dev, so it is only sent over https
  to skipwise.dev or one of its subdomains (or to `localhost` and
  `127.0.0.1`, http allowed, for tests); any other endpoint sends nothing,
  with a warning.
- **The job graph** comes from the running workflow file, read from the
  checkout or, before checkout, from the GitHub API with the run's token
  (`contents: read`). Only job names and `needs` are sent. A job whose
  `name:` uses an expression is sent under its id. Without access, or when
  the file can't be read or has over 200 jobs, the graph is left out.
- **Job times** come from, in order:
  1. the job whose name is the check's name;
  2. its matrix jobs, `<check> (...)`, sent as one: the worst result, first
     start to last end, plus `count` (how many jobs) and `runnerMs` (their
     summed run time);
  3. the step named like the check
     ([several checks in one job](#several-checks-in-one-job)): the step's
     own result and times, with its job's name in `in` (a matrix's steps
     merged the same way). When steps with that name are in two different
     jobs, the check is sent without times.

  A check with none of these is sent without times, and so is every check
  when the token may not read the run's jobs (no `actions: read`). Up to 200
  jobs are read.

- **Never changes the verdict:** any error, or no answer within 10
  seconds, is a warning; the gate stays green or red as it decided.
- **What runs next:** when the plan job also has
  `permissions: { id-token: write }`, the plan step sends its decisions
  right after deciding, so the dashboard's live view shows which checks are
  up next and which are skipped, and why. It sends the run's id and
  attempt, the stage, and per check its name, decision and fixed reason
  (an item check also its item count and how many ran, never item names),
  nothing else. Without that permission nothing is sent. It is best effort:
  any error, or no answer within 5 seconds, is one plain log line and the
  plan is unchanged.

## Planning a run

The planner takes these inputs:

1. **config**: the `.skipwise.json` contents.
2. **changedFiles**: the file paths changed in the push or pull request.
3. **hint** (optional): the checks the agent asks for, e.g. `["style", "types"]`.
   The action reads it from a `Skipwise-Run: style,types` line in the commit message.
   Names that are not checks are ignored and listed in the answer's `ignored`.
4. **stage**: `quick` (a push whose head commit has a `Skipwise-Run:` line)
   or `final` (no line, the default branch, or the merge queue). `final`
   runs every check, unless the config has `"skipOnFinal": true` and
   changedFiles is given: then it skips by paths and ignores the hint.
5. **passed** (optional): per check, an earlier pass on the same pull
   request, `{ "commit": "<sha>", "files": [...] }`, with the files changed
   since. Used only with `"reusePassed": true`; anything malformed is ignored.
6. **workflowFiles** (optional): the workflow file that runs Skipwise and
   the local ones it calls. Only these workflows are rule files; when
   missing or empty, every file under `.github/workflows/` is.

It answers `run` or `skip` for every check, with a reason. When everything
runs, it says why.

### Safety rules

1. **Unsure means run.** Bad config, bad input, or any error while
   planning: every check runs. When Skipwise can't name the checks at all,
   the plan job fails and the gate stays red. An unknown check name in the hint is ignored
   with a warning; the final run still runs every check.
2. **The final stage runs everything**, so nothing skipped reaches `main`,
   unless the repo opts in with `skipOnFinal` (then a pull request's final
   run skips by paths only).
3. **Changing the rules runs everything**: any [rule file](#rule-files),
   such as the workflow that runs Skipwise, `.github/actions/`, or
   `.skipwise.json` itself.
4. **The hint can only narrow a quick run**, among checks whose files changed.
   It never turns off an `always` check and does nothing in `final`.
5. **Every skip has a written reason.**
6. **A planned check must have a result.** A check the plan ran whose job
   or step skipped (its own `if:`, or a job it needs skipped), or that has
   no job or step named like it, turns the gate red, naming it.

A change that touches no check's files (for example only `README.md`) skips
those checks in `quick`; the final stage still runs them all (or skips them
too with `skipOnFinal`).

## Commands

| Command          | What it does                                             |
| ---------------- | -------------------------------------------------------- |
| `npm run ci`     | Type check, lint, unused-code check, format check, tests |
| `npm run format` | Fix formatting                                           |
| `npm test`       | Tests only                                               |

Node 22.18+ runs the TypeScript files directly; there is no build step.

## Folders

| Path             | What                                                                                                                                                                                                                                                     |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/`           | The planner (`config.ts`, `planner.ts`) and the action (`action.ts`, `event.ts`, `git.ts`, `github.ts`, `reuse.ts`, `supersede.ts`, `plan-output.ts`, `report.ts`, `live-plan.ts`, `job-graph.ts`, `check-jobs.ts`, `vars.ts`, `items.ts`, `summary.ts`) |
| `action.yml`     | The GitHub Action                                                                                                                                                                                                                                        |
| `stop/`          | The optional stop step (`stop/action.yml`, runs `src/stop.ts`)                                                                                                                                                                                           |
| `gate/`          | The gate step and dashboard report (`gate/action.yml`, runs `src/gate.ts`; `src/gate-needs.ts` reads its needs)                                                                                                                                          |
| `items/`         | The items step (`items/action.yml`, runs `src/item-step.ts`; `src/item-results.ts` reads its lines, `src/gate-items.ts` checks them in the gate)                                                                                                         |
| `full/`          | The `+full` helper step (`full/action.yml`, runs `src/full.ts`)                                                                                                                                                                                          |
| `retry/`         | The retry-once helper step (`retry/action.yml`, runs `src/retry.ts`)                                                                                                                                                                                     |
| `examples/`      | A ready-to-copy workflow, the helper workflow (`skipwise-after.yml`), `.skipwise.json` and agent instructions (`AGENTS.md`)                                                                                                                              |
| `scripts/`       | Supply-chain checks: new package versions 7+ days old (`release-age.mjs`), npm audit (`audit.mjs`)                                                                                                                                                       |
| `.github/`       | CI (run through Skipwise itself), Dependabot (7-day cooldown), PR template                                                                                                                                                                               |
| `.skipwise.json` | This repo's own checks                                                                                                                                                                                                                                   |

## License

[Functional Source License 1.1, MIT Future License](LICENSE.md)
(FSL-1.1-MIT). Use, change and run Skipwise freely, at any company size; the
one thing it does not allow is offering it, or something built from it, as a
competing product. Each release becomes MIT two years after it ships.
