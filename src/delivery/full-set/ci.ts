import { type ExtraTestJob } from "../../core/settings.ts";
import { type CallerSet } from "../site-names.ts";
import { ACQUISITION_JOB, retryableWord, retryJobOf, shardsOutputOf } from "../retry-jobs.ts";
import { type TestJob, TEST_STEP, PLAYWRIGHT_USES, RELEASE_RUN, SITE_BUILD, RELEASE_TEST_RUN, isBrowserWalk, runnerOf, testTierOf } from "../ci-jobs.ts";
import { CACHE, UPLOAD, DOWNLOAD, WRANGLER_VERSION, type Step, type Job, type Workflow, expression, scalar, HEAD, TOKEN, checkout, SETUP, ciCommand, DRAFT_HOLD, keepArtifacts, claudeInstall, nixVersionCheck, node26, cloudflare, CLOUDFLARE_SET, ASTRO_QUIET, PREVIEW_PROJECT, PREVIEW_MARKER, siteEnv } from "./steps.ts";

const NOT_RELEASED = "needs.changes.outputs.release != 'true'";
const CHECKED_RELEASE = "needs.changes.outputs.check-release == 'true'";
const NOT_DOCS_ONLY = "needs.changes.outputs.docs-only != 'true'";
const NOT_TESTS_ONLY = "needs.changes.outputs.tests-only != 'true'";
const BROWSER_NOT_REACHED = "needs.changes.outputs.browser == 'false'";
const plansBrowser = (set: CallerSet): boolean => set.ci.tests.some(isBrowserWalk);

const checksRelease = (set: CallerSet): boolean => set.kind === "code" && set.options.checkRelease;

// A repository that checks release pull requests runs every job but the classify step on the release run too.
const notReleased = (set: CallerSet): string => (checksRelease(set) ? "(" + NOT_RELEASED + " || " + CHECKED_RELEASE + ")" : NOT_RELEASED);

const changesJob = (set: CallerSet): Job => ({
  id: "changes",
  runsOn: runnerOf(set.options.publicRepository),
  timeout: 10,
  permissions: ["contents: read"],
  env: [["RELEASE", expression(RELEASE_RUN)]],
  outputs: [
    ["docs-only", expression("steps.classify.outputs.docs-only || 'false'")],
    ["tests-only", expression("steps.classify.outputs.tests-only || 'false'")],
    ["release", expression("env.RELEASE")],
    ...(plansBrowser(set) ? [["browser", expression("steps.classify.outputs.browser || 'true'")] as const] : []),
    ...(checksRelease(set) ? [["check-release", expression("env.RELEASE")] as const] : []),
  ],
  steps: [
    { if: "env.RELEASE != 'true'", ...checkout({ ref: HEAD, history: true }) },
    { if: "env.RELEASE != 'true'", ...SETUP },
    ciCommand("changes", { if: "env.RELEASE != 'true'", id: "classify", name: "classify the change as docs-only, tests-only or full" }, [
      ["BASE_SHA", expression("github.event.pull_request.base.sha")],
      ...(plansBrowser(set) ? [["PLAN_BROWSER", '"true"'] as const] : []),
    ]),
  ],
});

// A held job cancels the whole run on a push to a draft, and a site's preview link must still post.
const holds = (set: CallerSet, test?: TestJob): boolean => set.kind === "code" || test?.readsBuild === true;

const holdSteps = (hold: boolean): readonly Step[] => (hold ? [DRAFT_HOLD] : []);

const holdPermissions = (hold: boolean): readonly string[] => (hold ? ["contents: read", "actions: write"] : ["contents: read"]);

export const gitleaksCache = (kit: boolean): Step => ({
  name: "cache the gitleaks the kit pins",
  if: "runner.environment == 'github-hosted'",
  uses: CACHE,
  with: [
    ["path", "~/.cache/avi2dg-checks/gitleaks"],
    ["key", "gitleaks-" + expression("runner.os") + "-" + expression("runner.arch") + "-" + expression("hashFiles('" + (kit ? "src/delivery/gitleaks.ts" : "node_modules/@avi2dg/checks/src/delivery/gitleaks.ts") + "')")],
  ],
});

function staticJob(set: CallerSet, kit: boolean): Job {
  const hold = holds(set);
  return {
    id: "static",
    needs: "changes",
    if: notReleased(set),
    runsOn: runnerOf(set.options.publicRepository),
    timeout: 20,
    permissions: holdPermissions(hold),
    steps: [
      checkout({ ref: HEAD, history: true }),
      SETUP,
      ...holdSteps(hold),
      gitleaksCache(kit),
      { run: "bunx checks-workflows" },
      ...(set.options.secretsPack ? [ciCommand("secrets-pack", { name: "unpack the private secrets pack" }, [["PACK", expression("secrets.CHECKS_SECRETS_PACK")]])] : []),
      { run: "bun run lint" },
      { run: "bun run build" },
      { run: "git diff --exit-code" },
      { run: "bun run typecheck" },
    ],
  };
}

const docsJob = (set: CallerSet): Job => ({
  id: "docs",
  needs: "changes",
  if: notReleased(set),
  runsOn: runnerOf(set.options.publicRepository),
  timeout: 15,
  permissions: ["contents: read"],
  steps: [checkout({ ref: HEAD }), SETUP, { run: "bun run docs:build" }],
});

export const PULL_REQUEST_HEAD = expression("github.event.pull_request.head.sha");
export const PULL_REQUEST_BRANCH = expression("github.event.pull_request.head.ref");
export const PULL_REQUEST_NUMBER = expression("github.event.pull_request.number");

const siteJob = (set: CallerSet): Job => ({
  id: "site",
  needs: "changes",
  if: [notReleased(set), NOT_DOCS_ONLY, NOT_TESTS_ONLY].join(" && "),
  runsOn: runnerOf(set.options.publicRepository),
  timeout: 15,
  permissions: ["contents: read", "pull-requests: write"],
  env: [ASTRO_QUIET, CLOUDFLARE_SET],
  ...(plansBrowser(set) ? { outputs: [["browser", expression("needs.changes.outputs.browser")]] } : {}),
  steps: [
    checkout({ ref: HEAD }),
    SETUP,
    { note: "A fork's or Dependabot's pull request runs without the repository secrets, so it gets no preview.", if: "env.CLOUDFLARE_SET != 'true'", run: 'echo "the Cloudflare secrets are not set, so this run deploys no preview"' },
    ciCommand("preview-address", { id: "preview", if: "env.CLOUDFLARE_SET == 'true' && github.event_name == 'pull_request'", name: "read the preview address of the branch" }, [
      ...cloudflare,
      ["PROJECT", PREVIEW_PROJECT],
      ["BRANCH", PULL_REQUEST_BRANCH],
    ]),
    { env: [["VITE_PREVIEW_ORIGIN", expression("steps.preview.outputs.origin")]], run: "bun run build:site" },
    { run: "bunx checks-lint --stage built" },
    { if: "steps.preview.outputs.origin != ''", ...node26("Wrangler") },
    ciCommand("preview-deploy", { if: "steps.preview.outputs.origin != ''", name: "deploy the preview" }, [
      ...cloudflare,
      ["WRANGLER_SEND_METRICS", '"false"'],
      ["WRANGLER_VERSION", WRANGLER_VERSION],
      ["DIRECTORY", "dist"],
      ["PROJECT", PREVIEW_PROJECT],
      ["BRANCH", PULL_REQUEST_BRANCH],
      ["COMMIT_HASH", PULL_REQUEST_HEAD],
      ["COMMIT_DIRTY", '"true"'],
      ["ORIGIN", expression("steps.preview.outputs.origin")],
    ]),
    ciCommand("preview-comment", { if: "steps.preview.outputs.origin != ''", name: "post the preview link on the pull request" }, [
      TOKEN,
      ["PULL_REQUEST", PULL_REQUEST_NUMBER],
      ["MARKER", PREVIEW_MARKER],
      ["AUTHOR", "github-actions[bot]"],
      ["ORIGIN", expression("steps.preview.outputs.origin")],
      ["HEAD_SHA", PULL_REQUEST_HEAD],
    ]),
    {
      uses: UPLOAD,
      with: [
        ["name", SITE_BUILD],
        ["path", "dist"],
        ["include-hidden-files", "true"],
        ["retention-days", "1"],
        ["if-no-files-found", "error"],
      ],
    },
  ],
});

const testStep = (set: CallerSet, test: TestJob): Step => {
  const tier = testTierOf(test.run);
  const count = tier === undefined ? undefined : set.testTierShards?.[tier];
  const shard = count === undefined || count === 1 ? undefined : expression("matrix.shard") + "/" + count;
  return checksRelease(set) && tier !== undefined
    ? { id: TEST_STEP, env: [["CHECK_RELEASE", expression("needs.changes.outputs.check-release")], ["TEST_TIER", tier], ...(shard === undefined ? [] : [["TEST_SHARD", shard] as const])], run: RELEASE_TEST_RUN }
    : { id: TEST_STEP, run: scalar(test.run + (shard === undefined ? "" : ` --shard=${shard}`)) };
};

type TestRun = {
  readonly job: Job;
  readonly needs: readonly string[];
  readonly condition: string | undefined;
  readonly afterFailure: boolean;
  readonly shards: number | undefined;
};

const shardCountOf = (set: CallerSet, test: TestJob): number | undefined => {
  const tier = testTierOf(test.run);
  const count = tier === undefined ? undefined : set.testTierShards?.[tier];
  return count === 1 ? undefined : count;
};

const testCondition = (set: CallerSet, test: TestJob): string | undefined =>
  isBrowserWalk(test) ? "needs.site.outputs.browser != 'false'" : test.readsBuild ? undefined : notReleased(set) + " && " + NOT_DOCS_ONLY;

function testJob(set: CallerSet, test: TestJob, claudeVersion: string | undefined, kit: boolean): TestRun {
  const condition = testCondition(set, test);
  const needs = test.readsBuild ? "site" : "changes";
  const shards = shardCountOf(set, test);
  return { job: testJobOf(set, test, claudeVersion, kit, needs, condition, shards), needs: [needs], condition, afterFailure: false, shards };
}

function testJobOf(set: CallerSet, test: TestJob, claudeVersion: string | undefined, kit: boolean, needs: string, condition: string | undefined, count: number | undefined): Job {
  const hold = holds(set, test);
  return {
    id: test.name,
    ...(count === undefined ? {} : { matrix: ["shard", "[" + Array.from({ length: count }, (_, index) => index + 1).join(", ") + "]"] as const, failFast: false as const }),
    needs,
    ...(condition === undefined ? {} : { if: condition }),
    runsOn: typeof test.runsOn === "string" ? scalar(test.runsOn) : JSON.stringify(test.runsOn),
    timeout: 30,
    permissions: holdPermissions(hold),
    steps: [
      checkout({ ref: HEAD, history: true }),
      SETUP,
      ...holdSteps(hold),
      ...claudeInstall(claudeVersion),
      ...(test.name === "e2e" ? [gitleaksCache(kit), { run: "bunx checks-ci gitleaks" } satisfies Step] : []),
      ...(test.readsBuild
        ? [
            {
              uses: DOWNLOAD,
              with: [
                ["name", SITE_BUILD],
                ["path", "dist"],
              ],
            } satisfies Step,
          ]
        : []),
      ...(test.browsers === "" ? [] : [{ uses: PLAYWRIGHT_USES, with: [["browsers", scalar(test.browsers)]] } satisfies Step]),
      ...nixVersionCheck(set.options.setupNix && (test.name === "unit" || test.name === "e2e")),
      testStep(set, test),
      keepArtifacts("artifacts-" + expression("job.check_run_id"), "artifacts/"),
    ],
  };
}

function extraTestJob(set: CallerSet, job: ExtraTestJob): TestRun {
  const waits = [...new Set(["changes", ...(job.needs ?? [])])];
  const condition = notReleased(set) + " && " + NOT_DOCS_ONLY;
  return { job: extraTestJobOf(set, job, waits, condition), needs: waits, condition, afterFailure: job.runAfterFailure === true, shards: undefined };
}

function extraTestJobOf(set: CallerSet, job: ExtraTestJob, waits: readonly string[], condition: string): Job {
  const hold = holds(set);
  return {
    id: job.name,
    needs: waits.length === 1 ? "changes" : "[" + waits.join(", ") + "]",
    if: job.runAfterFailure ? expression("!cancelled() && " + condition) : condition,
    runsOn: runnerOf(set.options.publicRepository),
    timeout: 30,
    permissions: holdPermissions(hold),
    env: Object.entries(job.env ?? {}).map(([key, value]) => [key, scalar(value)] as const),
    steps: [
      checkout({ ref: HEAD, history: true }),
      SETUP,
      ...holdSteps(hold),
      ...claudeInstall(set.options.claudeVersion),
      ...(job.setup ?? []).map((command): Step => ({ run: scalar(command) })),
      { id: TEST_STEP, env: Object.entries(job.testEnv ?? {}).map(([key, value]) => [key, scalar(value)] as const), run: scalar(job.run) },
      keepArtifacts("artifacts-" + expression("job.check_run_id"), "artifacts/"),
    ],
  };
}

const testNamesOf = (set: CallerSet): readonly string[] => [...set.ci.tests, ...(set.extraTestJobs ?? [])].map(({ name }) => name);

const quotedWords = (words: readonly string[]): string => "'" + words.join(" ") + "'";

function skipsOf(set: CallerSet): string {
  const tests = testNamesOf(set);
  const afterSite = set.ci.tests.filter(({ readsBuild }) => readsBuild).map(({ name }) => name);
  const site = set.kind === "site" ? ["site"] : [];
  const choices: readonly (readonly [string, readonly string[]])[] = [
    [checksRelease(set) ? "needs.changes.outputs.release == 'true' && needs.changes.outputs.check-release != 'true'" : "needs.changes.outputs.release == 'true'", ["static", ...site, ...(set.options.docsBuild ? ["docs"] : []), ...tests]],
    ["needs.changes.outputs.docs-only == 'true'", [...site, ...tests]],
    ...(set.kind === "site" ? [["needs.changes.outputs.tests-only == 'true'", [...site, ...afterSite]] as const] : []),
    [BROWSER_NOT_REACHED, set.ci.tests.filter(isBrowserWalk).map(({ name }) => name)],
  ];
  const chosen = choices.flatMap(([test, jobs]) => (jobs.length === 0 ? [] : [test + " && " + quotedWords(jobs)]));
  return expression([...chosen, "''"].join(" || "));
}

const acquisitionNeed = (output: string): string => "needs." + ACQUISITION_JOB + ".outputs." + output;

// A run cancelled as a whole, such as by a newer push, runs nothing again.
function acquisitionJob(set: CallerSet, runs: readonly TestRun[]): Job {
  const names = runs.map(({ job }) => job.id);
  const sharded = runs.flatMap(({ job, shards }) => (shards === undefined ? [] : [job.id]));
  const word = ({ job, needs, shards }: TestRun): string => retryableWord({ name: job.id, shards, waits: needs.filter((need) => names.includes(need)) });
  return {
    id: ACQUISITION_JOB,
    needs: "[" + names.join(", ") + "]",
    if: expression("!cancelled() && contains(needs.*.result, 'cancelled')"),
    runsOn: runnerOf(set.options.publicRepository),
    timeout: 5,
    permissions: ["contents: read", "actions: read", "checks: read"],
    outputs: [["retry", expression("steps.plan.outputs.retry || '[]'")], ...sharded.map((name) => [shardsOutputOf(name), expression("steps.plan.outputs." + shardsOutputOf(name) + " || '[]'")] as const)],
    steps: [
      checkout({ ref: HEAD }),
      SETUP,
      ciCommand("acquisition", { id: "plan", name: "name the jobs GitHub cancelled before a runner took them" }, [TOKEN, ["JOBS", scalar(runs.map(word).join(" "))]]),
    ],
  };
}

// Only a sharded job holds a matrix, so the spread job carries none the retry must drop.
function retryJob({ job, needs, condition, afterFailure, shards }: TestRun, names: readonly string[]): Job {
  const waited = needs.filter((need) => names.includes(need)).map(retryJobOf);
  const passed = (need: string): string => "needs." + need + ".result == 'success'";
  const neededSuccess = needs.map((need) => (names.includes(need) ? "(" + passed(need) + " || " + passed(retryJobOf(need)) + ")" : passed(need)));
  const terms = [
    "!cancelled()",
    "contains(" + acquisitionNeed("retry") + ", '\"" + job.id + "\"')",
    ...(condition === undefined ? [] : ["(" + condition + ")"]),
    ...(afterFailure ? [] : neededSuccess),
  ];
  return {
    ...job,
    id: retryJobOf(job.id),
    ...(shards === undefined ? {} : { matrix: ["shard", expression("fromJSON(" + acquisitionNeed(shardsOutputOf(job.id)) + ")")] as const, failFast: false as const }),
    needs: "[" + [ACQUISITION_JOB, ...needs, ...waited].join(", ") + "]",
    if: expression(terms.join(" && ")),
  };
}

const DISPATCHED = "always() && github.event_name == 'workflow_dispatch'";

const dispatchedStatus = (name: string, outcome: string, context: string): Step =>
  ciCommand("commit-status", { if: DISPATCHED, name }, [TOKEN, ["JOB_STATUS", expression(outcome)], ["CONTEXT", context], ["ATTEMPTS", '"5"']]);

function gateJob(set: CallerSet): Job {
  const tests = testNamesOf(set);
  const needed = ["changes", "static", ...(set.kind === "site" ? ["site"] : []), ...(set.options.docsBuild ? ["docs"] : []), ...tests, ACQUISITION_JOB, ...tests.map(retryJobOf)];
  return {
    id: "checks",
    needs: "[" + needed.join(", ") + "]",
    if: "always()",
    runsOn: runnerOf(set.options.publicRepository),
    timeout: 5,
    permissions: ["contents: read", "statuses: write", "pull-requests: read"],
    steps: [
      checkout({ ref: HEAD }),
      SETUP,
      ciCommand("require-success", { name: "require every result to be success" }, [
        ["RESULTS", expression("toJSON(needs)")],
        ["SKIPS", skipsOf(set)],
        ["RETRIES", scalar(tests.join(" "))],
      ]),
      {
        ...dispatchedStatus("report the gate on the dispatched commit", "job.status", "checks"),
        note: "GitHub keeps a dispatched run's checks off the pull request, so the release pull request reads these statuses.",
      },
      { if: DISPATCHED, id: "title", continueOnError: true, env: [TOKEN], run: "bunx checks-commit-title" },
      dispatchedStatus("report the title as commitlint on the dispatched commit", "steps.title.outcome", "commitlint"),
    ],
  };
}

const CI_EVENTS = ["pull_request:", "  types: [opened, synchronize, reopened, ready_for_review]", "push:", "  branches: [main]", "workflow_dispatch:"];
export const BY_HAND = ["workflow_dispatch:"];

export function ciWorkflow(set: CallerSet, kit: boolean): Workflow {
  const runs = [...set.ci.tests.map((test) => testJob(set, test, set.options.claudeVersion, kit)), ...(set.extraTestJobs ?? []).map((job) => extraTestJob(set, job))];
  const names = runs.map(({ job }) => job.id);
  const tests = [...runs.map(({ job }) => job), acquisitionJob(set, runs), ...runs.map((run) => retryJob(run, names))];
  return {
    name: "ci",
    on: CI_EVENTS,
    concurrency: "ci-" + expression("github.event.pull_request.number || github.run_id"),
    ...(set.kind === "site" ? { env: siteEnv(set.names, ["pages"]) } : {}),
    jobs: [changesJob(set), staticJob(set, kit), ...(set.kind === "site" ? [siteJob(set)] : []), ...(set.options.docsBuild ? [docsJob(set)] : []), ...tests, gateJob(set)],
  };
}
