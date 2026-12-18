# Tech Debt Night Crew: implementation plan (rev 2)

Status: build order steps 1 and 2 are done. Steps 3 to 7 are not started.

## 1. Decisions
- Target: https://github.com/rishabhr54/dayjs, a fork of `iamkun/dayjs`. Its default branch is `dev` (detected with `gh repo view`). SonarCloud project `rishabhr54_dayjs`, org `rishabhr54`.
- Always pass `--repo rishabhr54/dayjs` and `--base <default>` to `gh pr create`, or `gh` would target the upstream parent.
- Fixer model: `qwen2.5:7b` through local Ollama. `qwen2.5-coder:7b` is not installed. Set via `OLLAMA_MODEL`.
- Ollama: the program starts `ollama serve` if `GET /api/tags` fails, then waits until it answers.
- The Gatekeeper has real merge rights. `DRY_RUN=1` turns merging off.
- Packages only from `@future-agi/*` (`omega-core`, `omega-sdk`, `omega-memory`). Nothing from `@omega/*`. Cookbook sources import `@omega/core` because they live in the monorepo. We import `@future-agi/omega-core`.
- No paid API keys. Secrets only in `.env`. `.env.example` is committed.
- Linux, Node 22.

## 2. Merge rule (changed)
PR analysis only shows new issues, so "issue gone" can't be checked on the PR. The Gatekeeper merges only when all three hold:
1. the SonarCloud quality gate for the PR is `OK`;
2. the tests pass;
3. the diff touches only the target file.

Otherwise it closes the PR with the reason.

A new state follows `merged`: `verify_closed`. After the default branch is re-analysed, query `issues/search` for the issue key. `CLOSED` means confirmed. Still `OPEN` after the wait window means the report flags it for a human. The result goes in the report. An issue is final only after this step.

## 3. SonarCloud analysis (confirmed in step 1)
- dayjs has no `sonar-project.properties`, which fits Automatic Analysis.
- A probe PR (rishabhr54/dayjs#1, branch `nightcrew/probe-pr`) was opened. SonarCloud registered it in `project_pull_requests/list` (base `dev`). The gate status read `NONE` right after, so analysis was not finished yet. The result is recorded under "Probe result" below.
- The Gatekeeper treats `NONE` as "keep waiting" until a timeout, then rejects with "gate never reported".

## 4. Omega building blocks (verified in the `.d.ts` files and cookbooks)
- Cookbook 39: `AgentWorkflowRunner`, `defineWorkflow`, `toolStep`, `agentStep`, `onEvent` writing each `workflow.checkpointed` event to disk (temp file, then rename), and `runner.resume(workflow, input, { checkpoint })`.
- Cookbook 41: `durable-task due-run` plus a worker. The schedule file holds `lastRunAt`, and the epoch id derives from it, so a repeated firing queues once.
- Cookbook 52: a supervisor for CLI subagents (`CommandSubagentRunner`, `SubagentSupervisor`) and mailbox recovery (`workers recovery-plan`, `apply-recovery`). This is the pattern for driving `tirion --prompt` as a worker.
- `FileOmegaDurableTaskJournalStore(filePath)` exists in `omega-core`: an append-only JSONL journal, keyed by idempotency key, that survives restarts. The smoke test confirms it.
- `defineCrew({ app, tasks })`: ordered tasks, each run by a named agent. `context` passes earlier outputs as data. Each task can have an `outputSchema` and a `guardrail`. There is no automatic handoff routing, and `kickoff` needs an `executionId` when the app has a journal.
- `OllamaChatProvider` / `createOllamaChatProvider({ baseUrl })`: native `/api/chat`.
- Tirion headless: `tirion -C <dir> --prompt "<text>" --access workspace --prompt-permission-mode fail-on-ask --format result-json --build-provider-profile ollama --build-base-model qwen2.5:7b`. The Ollama profile exists and lists `qwen2.5:7b`. A real test run is still to do in step 3, and flag spellings get rechecked then.

## 5. Crew design
The four agents are an Omega crew with tasks in this order: Scout → Fixer → Gatekeeper → Reporter. Handoffs are explicit through `context` and the on-disk issue store, not through the model.
- Deterministic logic lives in tools (plain functions): Sonar client, git, `gh`, test runner, state store. Scout, Fixer and Gatekeeper tasks call those tools in fixed code paths. No LLM decides a merge.
- Only the **Reporter** is an Ollama-powered Omega agent (`ollama:qwen2.5:7b`). It receives the run summary JSON as `context` and writes the morning report. The tool writes `runs/morning-report.md`. If the model fails, a template fallback writes the report so the run never ends without one.
- The Fixer's LLM work happens inside `tirion --prompt`, which uses the local Ollama model.
- The crew runs once per issue for Scout → Fixer → Gatekeeper (one at a time) and once per night for the Reporter. Each issue is a journaled durable task. `executionId` is the issue key.

## 6. State machine
`queued → fixing → tested → pr_open → gate_wait → merged → verify_closed (done)`. Any non-terminal state can go to `rejected` with a reason.
- A transition table with guards makes illegal jumps throw.
- Record: `issueKey`, `rule`, `file`, `state`, `branch`, `prNumber`, `attempts`, `reason`, timestamps.
- Checkpoint before and after each side effect. Boot logs `resumed <issue> from step X`.
- **Dedupe set** (`runs/state/seen.json`, atomic write): every issue key ever queued, and every merged or rejected key. The Scout skips any key in it, even if SonarCloud's list is stale. It survives across runs.

## 7. Agents
1. **Scout** (plain code). `issues/search` with project, org, `statuses=OPEN`, paged. Keeps code smells and minor bugs, single file, rule in the allowlist. It drops hotspots and vulnerabilities, and anything in the dedupe set.
2. **Fixer** (`tirion --prompt`, Ollama).
   - Strictly one issue at a time.
   - Before each fix: `git fetch origin`, detect the default branch with `gh repo view --json defaultBranchRef`, then create or reuse `nightcrew/<issueKey>` from `origin/<default>`.
   - The prompt holds the issue, file and rule, and limits edits to that file.
   - Afterwards `git diff --name-only` must list only the target file. Otherwise revert and reject.
   - Run `npm test`. A pass gives `tested`. A fail retries up to N times, then `rejected`.
3. **Gatekeeper** (plain code). Push, then `gh pr list --head` before `gh pr create`. Poll the gate with backoff. Apply the merge rule from section 2. Then run `verify_closed`.
4. **Reporter** (Ollama agent, section 5). It writes `runs/morning-report.md` with merged, rejected with reasons, restarts, `verify_closed` results and items needing a human. It posts to `DISCORD_WEBHOOK_URL` when set.

## 8. Idempotency
Reuse an existing branch. Skip a fix when the branch already has the fix commit. Look up a PR before creating one. Check whether a PR is already merged or closed before acting. Dedupe on the issue key across runs.

## 9. Logging and pacing
- Timestamped log of every step in `runs/night-<date>.log`, including "resumed from step X". These logs and `runs/morning-report.md` are committed for the hackathon. Only `runs/state/` is ignored.
- Each issue runs in try/catch, so one bad issue never stops the run.
- Pacing spreads the queue over a configurable window (default 8h or more), with backoff on rate limits. Clean shutdown on SIGTERM and SIGINT.
- The log redacts secrets, so committing it is safe.

## 10. Tests (vitest)
Valid and invalid transitions. Checkpoint round-trip and resume from each state with stubbed side effects. Dedupe set persistence. Idempotent branch and PR reuse. The merge rule: each of the three conditions failing alone blocks the merge. Scout filtering against a fixture. Default-branch detection.

## 11. Config and docs
- `.env.example` is written. The README covers agents, setup, running and the pull-the-plug test (`kill -9` mid-fix, restart, check "resumed from step X" and no duplicate branches or PRs).
- `.gitignore`: `node_modules/`, `.env`, `dist/`, `.omega/`, `runs/state/`, `work/`, `coverage/`.
- SonarQube on this repo: small functions, no empty catches, no duplicated literals. A `sonar-project.properties` file comes with step 7.

## 12. Risks
- A 7B model is weak at code edits, so expect many rejections. The file-only diff, the tests and the gate are the safety net.
- The gate can be slow or report `NONE`. The Gatekeeper times out and rejects.
- Real merge rights make a wrong merge costly, hence the three-way rule, one issue at a time and `DRY_RUN`.

## 13. Build order
1. Verify cookbooks, Tirion flags, journal store, Ollama, and the SonarCloud PR analysis (done).
2. Scaffold, scripts, `.env.example` (done, with `.gitignore` updated).
3. State machine, store, dedupe set and logger, with tests.
4. Sonar, git and gh helpers, then the Scout.
5. Fixer, Gatekeeper, Reporter, and the crew wiring.
6. Main loop, pacing and resume.
7. README, `sonar-project.properties` and a dry run.

## Probe result
PR #1 on `rishabhr54/dayjs` (base `dev`) was analysed by SonarCloud. The PR's one check, from `sonarqubecloud[bot]`, finished green and the PR was mergeable. SonarCloud listed the PR in `project_pull_requests/list`. I did not read the gate's `OK` status through `project_status`, so step 4 must verify that response shape. The PR was closed unmerged and its branch deleted.
