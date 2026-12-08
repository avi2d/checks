---
kind: reference
audience: consumers
---
# checks-ci-wiring

`checks-ci-wiring` verifies that required commands run in the repository's own pull request workflows.

## What it checks

A repository whose workflows call `checks-release-pr` or `checks-release-tag` must hold `CHANGELOG.md` at its root in `HEAD`.
An untracked file does not satisfy the check.
The check follows package scripts and shell scripts for these calls.

The kit requires `bunx checks-commit-title` on every pull request.
A step that calls `bun src/delivery/commit-title.ts` or `./node_modules/.bin/commitlint` directly still satisfies the check.
It requires `bun run lint`, `bun run build`, `bun run typecheck` and `bun run test` for each of those scripts that `package.json` defines.
When `package.json` defines both `test:unit` and `test:e2e`, a pull request step for each tier also satisfies `bun run test`.
A tier step runs `bun run test:unit`, `bun run test:e2e`, or `bunx checks-ci test` with `TEST_TIER` set to `unit` or `e2e` in the step's environment.
A full suite run outside pull requests cannot replace a missing pull request tier.
A `build` script also requires `git diff --exit-code`.
The target branch is the pull request base in CI, else the branch `refs/remotes/origin/HEAD` names, else the default branch of the repository in GitHub's event, else `main`.
A `pull_request` trigger without a branch filter covers every target branch.

A repository whose workflow files are the set [checks-workflows](checks-workflows.md) writes passes this part, since the set runs every gate.

Each command needs its own plain `run` step.
A step can call a path command through `bun run`.
The check follows local reusable workflows but not remote reusable workflows.
It refuses a step or job with `if: false` or `continue-on-error: true`.
It also refuses a workflow that does not trigger on both `opened` and `synchronize` pull requests to the target branch.
A path filter cannot cover every pull request and therefore cannot satisfy the check.
It refuses a reference to a workflow or job the repository does not hold.
Each literal `checks-release-pr` workflow argument and each `checks-release-tag` argument names a workflow file, so every one must match a file under `.github/workflows/`.
The check skips `--allow-non-default-branch`, `--help`, `-h`, and `--version` with its next argument in `checks-release-pr` calls.
A call counts directly, through `bunx`, or through `bun` or `bun run` with the bin's path or its source file.
An argument built from a variable or an expression is known only when the job runs, so the check passes over it.
An argument built by command substitution is known only when the job runs, so the check passes over it.
Each `on.workflow_run.workflows` entry names a workflow by its `name`, so every one must match a name in the repository.
A workflow without a `name` answers to its path from the repository root.
A local reusable `uses` must name a file under `.github/workflows/` that the repository holds.
Each `needs` entry names a job in the same workflow, so every one must match a job id in that file.
Each refusal names the file, the line and the missing workflow or job.

### Runners

It also judges the runner of every job in every workflow.
A mutation job has a run step that calls `stryker run`, `checks-mutation`, `checks-mutation-compare`, or `checks-ci mutation shard`.
Calls count directly or through `bun`, `bun run`, or `bunx`.
The call counts too through a `package.json` script or a shell script in the repository.
A command runs a shell script by a path inside the repository, such as `tools/mutate.sh` or `./mutate.sh`, or as a `bun` target that no `package.json` script names.
The path resolves from the directory the command runs in: the step's `working-directory`, the job's or the workflow's `defaults.run.working-directory`, `bun --cwd` and a literal `cd`.
A script file runs in its caller's directory, and a `package.json` script runs from the repository root.
A path the check cannot know before the run, such as one built from an expression or a variable, reaches no file.
A file counts as a shell script when its name ends in `.sh` or its first line names `sh`, `bash`, `dash`, `ksh` or `zsh`.
The call counts as a command of its own or inside a command substitution, never as an argument to another command.
A here-document that `sh`, `bash`, `dash`, `ksh` or `zsh` reads is a script, and its calls count.
The text of any other here-document is data, so a call there counts only inside a command substitution when the delimiter is unquoted.
A mutation job never names `CI_RUNS_ON` directly in `runs-on`, as `vars.CI_RUNS_ON` or `vars['CI_RUNS_ON']`, so an override for an outage cannot send its mutation runs to hosted runners.
In a private repository any other job that names `CI_RUNS_ON` in `runs-on` carries exactly the hosted-default expression `${{ vars.CI_RUNS_ON || 'ubuntu-latest' }}`.
A public repository carries no self-hosted runner on a job a fork can reach, because a pull request from a fork would run its own code on that runner.
A fork reaches a job through `pull_request`, `pull_request_target`, `pull_request_review`, `pull_request_review_comment` or `issue_comment`, directly, through a local reusable workflow a reached job calls, or through a `workflow_run` trigger that names a reached workflow.
Such a job refuses a literal `self-hosted` label, a label that interpolates an expression, a runner `group` and any other expression.
It also refuses a label in a set declared under `workflows.mutationRunsOn` or `workflows.selfHostedRunsOn` in `checks.config.ts`.
A `runs-on` that is exactly `${{ matrix.<key> }}` judges each matrix value as its own labels.
The values for the key are the combinations its axis values form, without combinations an `exclude` entry removes, plus its `include` rows, which merge into the original combinations they match and otherwise run as their own combinations.
It refuses a value that names `self-hosted` or falls inside a label set declared under `workflows.mutationRunsOn` or `workflows.selfHostedRunsOn` in `checks.config.ts`.
Any other expression refuses as unresolvable.
A job on `push` or another trigger no fork reaches may still name self-hosted labels.
In a private repository each mutation job carries exactly the labels the consumer declares under `workflows.mutationRunsOn` in `checks.config.ts`.
Every other job there carries exactly the hosted-default expression, or exactly one of the label sets the consumer declares under `workflows.selfHostedRunsOn` in `checks.config.ts`.
A `checks` object in `package.json` that still sets `mutationRunner` or `selfHostedRunners` fails the gate with exit 2, naming the key it moves to.
A job there also carries `runs-on: ${{ needs.<job>.outputs.runs-on }}` when the same workflow needs that job and that job calls the runner pick.
The pick is the repository file `runner.yml` under `.github/workflows/`.
A workflow of another repository is not the pick.
A public repository still refuses that expression on a job a fork can reach.
The resolved label cannot be shown to be a hosted runner before the run.
A repository without those declarations fails each job they would pin until it declares them.
The check knows a repository is private only from GitHub's event, so a run outside CI judges only the rules that hold in either.

### Mutation jobs

A repository runs mutation only through the `mutation.yml` that [checks-setup](checks-setup.md) writes.
The check refuses a `mutation.yml` that differs from that file by a byte.
It refuses every other mutation job, a job with a run step that calls mutation as [Runners](#runners) defines it.
The written `mutation.yml` runs on the hosted runner in every repository, so the runner rules above pass over it.
A hand-rolled job refusal names the workflow file and the job, and the `mutation.yml` refusal names only the file.

### Bun version

It also judges every step that uses `oven-sh/setup-bun`.
A step at ref `v2`, `v2.<minor>` or `v2.<minor>.<patch>` resolves its effective version in the order setup-bun v2 reads it.
A step at any other ref or at none fails, because the check knows only setup-bun v2's version resolution.
An input name matches in any case, as GitHub reads it.
The step input `with.bun-version` wins when it names a version, and an unquoted number counts as the text GitHub passes.
Else the file the step input `with.bun-version-file` names decides by its basename, when it yields a version.
A `package.json` file reads `packageManager` after `bun@`, and reads `engines.bun` only when `packageManager` is absent or holds no `bun@`.
A `.tool-versions` file reads the rest of the first line that starts with `bun`.
A `.bun-version` or `.bumrc` file reads the whole trimmed file.
Else the `package.json` at the workspace root reads the same way.
Else setup-bun installs latest.
A blank version counts as none.
A repository passes by writing the fleet version to `.bun-version` and naming that file in each step's `with.bun-version-file`.
The fleet version is the version the kit ships in its own `.bun-version`.
The step fails the check when the version is missing or differs from the fleet bun version.
A range fails because it differs from the fleet version.
A version built from an expression fails because it cannot be shown equal before the run.
A step that uses `./.github/actions/setup`, the setup action [checks-workflows](checks-workflows.md) writes, reads `.bun-version`.
The step fails the check when `.bun-version` is missing or differs from the fleet bun version.
This rule skips a repository with no setup-bun step and no setup step.
A kit release that moves the fleet version turns each consumer red until its pin follows.
Each refusal names the workflow file and line, the version found and where it was read, and the fleet version.

### Release schedule

It refuses a workflow that triggers on `schedule` and releases, unless the repository is a public package that publishes to npm.
That release runs at most once a day.
A workflow releases when a run step calls `checks-release-pr`, `checks-release-tag` or `checks-release-publish`.
A call counts directly, through `bunx`, or through `bun` or `bun run` with the bin's path or its source file.
A call through a `package.json` script counts, as `bun run <script>` where the named script releases.
A call through a local reusable workflow counts, as a job that uses a file under `.github/workflows/` that releases.
A call through a repository shell script counts, as a path inside the repository whose file releases.
A workflow also releases when a run step publishes to npm, as [checks-release-preflight](checks-release-preflight.md) reads it, directly or through one of those paths.
Text that only names a release bin, such as an `echo`, never counts.
A repository publishes to npm when one of its workflows runs `npm publish` or `checks-release-publish`, the same ways a release call counts, and its `package.json` does not set `private` to `true`.
A run outside CI cannot read whether the repository is private, so there it refuses only for the `package.json` field or the missing publish step.
A daily release has one `cron` entry with one minute and one hour.
Any other release runs when someone starts it, as [checks-release-pr](checks-release-pr.md#when-it-runs) says.
Each refusal names the workflow file, the line of its `schedule` trigger and what to change.

### Schedules

It accepts a schedule in the flake workflow only if the file matches what [checks-workflows](checks-workflows.md#flake-schedule) writes from `workflows.flakeCron`.
The flake schedule runs at most once a day, with one minute and one hour.
Apart from the release and flake schedules, it accepts only a weekly advisory scan in a public repository.
A test, mutation, browser, or whole-tree workflow starts only by hand, with `gh workflow run`.
A workflow scans advisories when a run step calls `checks-advisories`, the same ways a release call counts.
Every other run step is then a `bun install`, and no job calls a reusable workflow.
A weekly scan has one `cron` entry with one minute, one hour and one weekday, and `*` for the day of the month and the month.
It refuses an advisory scan that runs more often, and any scheduled advisory scan in a private repository.
A run outside CI cannot read whether the repository is private, so it refuses a scan there only for the cron.
A workflow that releases on a schedule is judged only by the release rule above.
Each refusal names the workflow file, the line of its `schedule` trigger and what to change.

### Job timeouts

Every job sets `timeout-minutes` to a number of at most 60, so no job runs for hours.
A job without one would hold its runner for GitHub's 360-minute default when a step hangs.
It refuses a job that sets no `timeout-minutes`, sets more than 60, or sets an expression it cannot read before the run.
A job that calls a reusable workflow with `uses` sets no timeout, and the called workflow's jobs are judged in their own file.
Each refusal names the workflow file, the job and the limit.

## What it reads

The bin reads `.github/workflows/*.yml`, `*.yaml`, the `scripts`, `private` and `workspaces` fields in `package.json`, each workspace `package.json` and the shell scripts those steps and scripts run from the working tree.
It reads these keys from `checks.config.ts`:

| Key | What it changes |
| --- | --- |
| `workflows.mutationRunsOn` | The required runner labels for mutation jobs in a private repository and the labels refused on jobs a fork can reach in a public repository. |
| `workflows.selfHostedRunsOn` | The allowed self-hosted runner label sets in a private repository and the labels refused on jobs a fork can reach in a public repository. |
| `workflows.mutationShardCount` | The generated mutation workflow the gate compares with `mutation.yml` and with the workflow set. |
| `workflows.repositoryVisibility` | The visibility for generating the workflow set the gate compares with the held files. |
| `workflows.releaseAssets` | The release assets job in the generated workflow set the gate compares with the held files. |
| `workflows.platformPackages` | The platform binary jobs and steps in the generated workflow set the gate compares with the held files. |
| `workflows.testShards` | The test tier matrix jobs in the generated workflow set the gate compares with the held files. |
| `workflows.extraTestJobs` | The extra test jobs in the generated workflow set the gate compares with the held files. |
| `workflows.setupNix` | The `nix --version` step in the generated unit, e2e, release suite, flake, and whole-tree test jobs of code repositories. |
| `workflows.flakeCron` | The flake schedule in the generated workflow set and the scheduled flake workflow the gate accepts. |
| `workflows.handWrittenFiles` | The hand-written workflow files the gate accepts beside the generated workflow set. |

The runner policy reads repository visibility from the GitHub event, not `workflows.repositoryVisibility`.
It checks that `HEAD:CHANGELOG.md` is a committed file at the repository root when workflows use the release tools.
It reads each shell script that a shell script it reads runs, until none is left.
It reads each file a setup-bun step names for its version.
It reads `.bun-version` for each step that uses the local setup action.
It reads the fleet pin from the kit's own `.bun-version`.
It reads the target branch from `GITHUB_BASE_REF`, then from `refs/remotes/origin/HEAD` and then from the event file `GITHUB_EVENT_PATH` names.
It reads whether the repository is private from `repository.private` in that event file.
It reads the repository's owner and name from `GITHUB_REPOSITORY`, then from the `origin` remote's GitHub URL.
It parses the workflows with `Bun.YAML` without executing them.

## Arguments

It takes no arguments.

## Exit codes

| Code | Result |
| --- | --- |
| 0 | Every required command has a reachable step. |
| 1 | A repository using the release tools lacks `CHANGELOG.md` at `HEAD`, a required command is missing or blocked, a job runs on the wrong runner, a job runs mutation outside the mutation workflow, a `mutation.yml` differs from the file checks-setup writes, a workflow names a missing workflow or job, a bun setup step drifts from the fleet bun version, a workflow that releases runs on a schedule outside a public npm package or more than once a day, a schedule falls outside the release, advisory, and generated flake rules, or a job can run for more than 60 minutes. |
| 2 | A workflow or `package.json` cannot be decoded, `checks.config.ts` does not load or sets an unknown key, a runner key or `workflows.mutationShardCount` does not decode, a `checks` object in `package.json` still sets a runner key, or the kit's own `.bun-version` is missing, unreadable or blank. |

## Sample output

A missing step produces a report like this:

```
ci-wiring: 1 of 6 gate(s) do not run on pull requests to main:
  bun run test
    no run step invokes it
```

A mutation job that names `CI_RUNS_ON` in `runs-on` produces a report like this:

```
ci-wiring: 1 job(s) run on the wrong runner:
  .github/workflows/mutation-compare.yml job mutation-compare: a mutation job reads CI_RUNS_ON, so an override moves its mutation runs off [self-hosted, gpu, x64]; set runs-on: [self-hosted, gpu, x64]
```

A job that runs Stryker itself produces a report like this:

```
ci-wiring: 1 job(s) run mutation outside the mutation workflow:
  .github/workflows/stryker.yml job mutation: run mutation only from the .github/workflows/mutation.yml checks-setup writes
```

A `mutation.yml` that differs from the file checks-setup writes produces a report like this:

```
ci-wiring: .github/workflows/mutation.yml differs from the file checks-setup writes: delete it and run checks-setup to write it again
```

A reference to a missing workflow produces a report like this:

```
ci-wiring: 1 reference(s) name a missing workflow or job:
  .github/workflows/daily-release.yml line 31: names missing workflow commitlint.yml
```

A workflow that releases on a schedule in a repository that publishes nothing to npm produces a report like this:

```
ci-wiring: 1 workflow(s) release on a schedule:
  .github/workflows/daily-release.yml line 3: only a public package that publishes to npm releases on a schedule; drop the schedule, so a release runs only when someone starts it
```

A scheduled test run and a daily advisory scan produce a report like this:

```
ci-wiring: 2 workflow(s) run on a schedule:
  .github/workflows/advisories.yml line 3: the advisory scan runs more than once a week; keep one cron at a minute, an hour and a weekday, such as "15 5 * * 1"
  .github/workflows/whole-tree-run.yml line 4: drop the schedule, so it runs only when someone starts it with gh workflow run
```

A job that sets no timeout produces a report like this:

```
ci-wiring: 1 job(s) can run for hours:
  .github/workflows/ci.yml job checks: the job sets no timeout-minutes, so a hung run holds its runner for GitHub's 360 minute default; set timeout-minutes to a number of at most 60
```

## When it runs

`checks-lint` runs it on every pull request in every repository.

## Related topics

- [checks-lint](checks-lint.md)
- [Native settings](../configs/native-settings.md)
