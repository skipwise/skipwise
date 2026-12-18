# CLAUDE.md — skipwise

Skipwise (skipwise.dev): a CI planner that lets an agent run only the checks
its change needs, so it gets an answer in a minute or two, with one required
gate check that turns green only after everything has run on the final
commit. Nothing skipped ever reaches `main` untested.
Node + TypeScript (run directly by Node, no build step).

**Design philosophy:** one job, done safely · fail open (unsure = run it) ·
setup in 5 minutes · YAGNI.

---

## Where to look

| Need                                   | Go to                                          |
| -------------------------------------- | ---------------------------------------------- |
| The planner                            | `src/planner.ts`                               |
| The GitHub Action                      | `action.yml`, `src/action.ts`                  |
| The stop step                          | `stop/action.yml`, `src/stop.ts`               |
| Supply-chain checks                    | `scripts/release-age.mjs`, `scripts/audit.mjs` |
| Decisions so far (name, license, plan) | auto memory                                    |

## Public repo (STRICT)

This repo will be public. Never commit private details: hostnames, IPs,
internal URLs or domains, other private repos, machine or tool names from
the owner's setup, emails, tokens. Those live in `CLAUDE.local.md` (not in
git). Commit with the GitHub noreply email set in this repo's git config.

---

## 1. Communication

| Situation                          | Action                                                                 |
| ---------------------------------- | ---------------------------------------------------------------------- |
| Clear task, structural change      | Proceed                                                                |
| Clear task, behavioral change      | Ask first                                                              |
| Ambiguous requirements             | Ask to clarify                                                         |
| Multiple valid approaches          | Pick one, say it in one line, ask yes/no; list options only when asked |
| Unsure if structural or behavioral | Ask                                                                    |

**Structural:** types, files, plumbing that follows an agreed design.
**Behavioral:** what a repo using Skipwise sees changes — which checks run or
skip, when the gate turns green, the config format, a default. Never assume
these; a wrong skip rule can let broken code through.

When proposing: what you'll change, why, and the effect, in 2-3 sentences.
If you find a bug while doing something else, report it — don't silently fix it.

## 2. Planning (STRICT)

**Before any task touching 3+ files or taking multiple steps, describe the plan
and wait for approval.** Short and plain: what's changing and why (one
sentence) · every file touched (file → what changes) · numbered steps · risk,
or "none". Skip it for trivial 1-2 file changes.

## 3. YAGNI (STRICT)

Build only what the current task uses. No optional settings "for
flexibility", no helpers called once, no abstractions for one use. The
dashboard, GitHub App and their database live outside this repo; here only
the action's side of them (report mode). Not built on purpose: a CLI and
licensing checks — don't add them until the build plan reaches them.

## 4. Code

- **Safety first:** when the planner can't decide, is down, or sees a change
  to CI files or its own config, the answer is "run everything". Every skip
  carries a written reason.
- **One file, one job.** oxlint caps files at 300 lines and functions at 120
  (blank lines and comments don't count; tests exempt). When a file trips it,
  ask "what second job did this pick up?" — don't split down the middle.
- **Types:** strict TypeScript, no `any`, no `@ts-ignore` without a reason in
  a comment, no `as` casts to silence errors. Only erasable syntax (Node runs
  the `.ts` files directly), so no enums or namespaces.
- **Naming:** files kebab-case; functions camelCase; constants
  SCREAMING_SNAKE_CASE. Imports use relative paths with the `.ts` extension.
- Formatting is oxfmt (no semicolons, double quotes). Never hand-format; run
  `npm run format` once, right before each commit.

## 5. Debugging

1. Reproduce → 2. add temporary logging → 3. show the evidence →
2. confirm the root cause with the user → 5. minimal fix. Never guess a fix.

## 6. Documentation (STRICT)

Change the structure (folders, scripts, config format, commands) → update
`README.md` in the same commit.

## 7. Build & test

```bash
npm run ci           # typecheck + lint + knip + format:check + test — CI runs it on every PR
npm run format       # fix formatting
npm test             # node --test on src/**/*.test.ts and scripts/*.test.ts
```

The repo is small, so `npm run ci` locally is fine (seconds). CI red: run the
failing check locally, fix it, then push.

Dependencies: `.npmrc` pins exact versions and blocks install scripts. Add a
package only with a version that has been public for 7+ days, and say why it
is needed. Never `npm audit fix --force`.

## 8. Git and PRs

- One job per branch; keep the main checkout on `main`.
- **Commits:** imperative, lowercase start, no `Co-Authored-By`
  (e.g. `add path rules to the planner`).
- **CI runs through Skipwise** (`.skipwise.json`): while working, end every
  commit message with a `Skipwise-Run:` line naming the checks the whole PR
  still needs on the quick run, leaving out checks already run locally (only
  the latest commit's line counts; e.g. `Skipwise-Run: test,lint`).
  When done, push one commit without the line (an empty commit is fine);
  everything runs then and `gate` must be green before merging.
- **PR:** one job per PR. Title = the main commit's style. Body follows
  `.github/pull_request_template.md`:
  - `## What` — one bullet per change with a **bold** lead-in; why; user
    decisions with their date.
  - `## Checks` — the real commands and results, and the preview link when
    there is one.
  - Always add labels: `feature`, `fix`, `chore`, `docs`, `deps` or `security`.
- **Merging:** only on the user's word, only with CI green, always a regular
  merge (never squash). After merge: delete the branch and pull `main`.
- Don't push while debugging; keep changes local until the user confirms.

## 9. Compaction

When context is compressed, preserve: files modified · task state (done vs
next) · commands run and their results · branch, PR number and recent commits ·
user decisions.
