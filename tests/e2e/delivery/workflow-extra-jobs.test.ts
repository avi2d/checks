import { $ } from "bun";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { Schema } from "effect";
import { withoutPullRequestEvent } from "../../lib/env.ts";
import { evaluated, jobRuns } from "../../lib/workflow-expressions.ts";
import { CHECKOUT, fixtureRepos, ran } from "../lib/fixture-repo.ts";

const open = fixtureRepos("checks-workflow-extra-jobs-");
const WORKFLOWS = join(CHECKOUT, "src", "delivery", "workflows.ts");
const PLAIN_STEPS = join(CHECKOUT, "src", "delivery", "plain-steps.ts");
const CI = join(CHECKOUT, "src", "delivery", "ci", "main.ts");

const SANDBOX = {
  name: "sandbox",
  env: { SANDBOX_TESTS: "1", SANDBOX_TOKEN: "${{ secrets.SANDBOX_TOKEN }}" },
  setup: ["npm install --global acme-sandbox@1.2.3"],
  run: "bunx checks-test --tier=live",
};

const configWith = (jobs: readonly unknown[]): string => `export default { workflows: { extraTestJobs: ${JSON.stringify(jobs)} } };\n`;

const repoWith = async (config: string | undefined) => {
  const repo = await open({
    "package.json": JSON.stringify({ name: "acme", private: true }),
    "tests/e2e/one.test.ts": "export {};\n",
    ...(config === undefined ? {} : { "checks.config.ts": config }),
  });
  await repo.commit("test: declare an extra test job");
  return repo;
};

const ciOf = async (dir: string): Promise<unknown> => Bun.YAML.parse(await Bun.file(join(dir, ".github/workflows/ci.yml")).text());

const decodeSandboxCi = Schema.decodeUnknownSync(Schema.Struct({
  jobs: Schema.Struct({
    sandbox: Schema.Struct({
      steps: Schema.Array(Schema.Struct({ id: Schema.optionalKey(Schema.String), run: Schema.optionalKey(Schema.String) })),
    }),
  }),
}));

test("a declared extra test job is written with its env, setup and command, and the checks job requires it instead of leaving it out", async () => {
  const repo = await repoWith(configWith([SANDBOX]));
  const env = withoutPullRequestEvent();
  const written = await ran($`bun ${WORKFLOWS} --write`.cwd(repo.dir).env(env));
  expect(written.exitCode).toBe(0);
  expect(await ciOf(repo.dir)).toMatchObject({
    jobs: {
      sandbox: {
        needs: "changes",
        env: SANDBOX.env,
        steps: expect.arrayContaining([{ run: "npm install --global acme-sandbox@1.2.3" }, { id: "test", run: "bunx checks-test --tier=live" }]),
      },
      checks: { needs: ["changes", "static", "unit", "e2e", "sandbox", "acquisition", "unit-retry", "e2e-retry", "sandbox-retry"] },
    },
  });
  const reread = await ran($`bun ${WORKFLOWS}`.cwd(repo.dir).env(env));
  expect(reread.exitCode).toBe(0);
  const steps = await ran($`bun ${PLAIN_STEPS}`.cwd(repo.dir).env(env));
  expect(steps.exitCode).toBe(0);
});

test("the setup command runs before the test step in the same job instead of after it or in another job", async () => {
  const repo = await repoWith(configWith([SANDBOX]));
  const written = await ran($`bun ${WORKFLOWS} --write`.cwd(repo.dir).env(withoutPullRequestEvent()));
  expect(written.exitCode).toBe(0);
  const { jobs: { sandbox: { steps } } } = decodeSandboxCi(await ciOf(repo.dir));
  const setupIndex = steps.findIndex((step) => step.run === "npm install --global acme-sandbox@1.2.3");
  const testIndex = steps.findIndex((step) => step.id === "test");
  expect(setupIndex).toBeGreaterThan(-1);
  expect(testIndex).toBeGreaterThan(-1);
  expect(setupIndex).toBeLessThan(testIndex);
});

test("a hand-written extra test job still fails the workflow-set check instead of being kept as custom", async () => {
  const declared = await repoWith(configWith([SANDBOX]));
  const env = withoutPullRequestEvent();
  expect((await ran($`bun ${WORKFLOWS} --write`.cwd(declared.dir).env(env))).exitCode).toBe(0);
  const handWritten = await repoWith(undefined);
  await $`mkdir -p .github && cp -R ${join(declared.dir, ".github")}/. .github/`.cwd(handWritten.dir).quiet();
  const result = await ran($`bun ${WORKFLOWS}`.cwd(handWritten.dir).env(env));
  expect(result.exitCode).toBe(1);
  expect(result.text).toContain(".github/workflows/ci.yml: differs from the file checks-workflows writes");
});

test("a hand edit to a declared extra test job fails the workflow-set check instead of passing", async () => {
  const repo = await repoWith(configWith([SANDBOX]));
  const env = withoutPullRequestEvent();
  expect((await ran($`bun ${WORKFLOWS} --write`.cwd(repo.dir).env(env))).exitCode).toBe(0);
  const path = join(repo.dir, ".github/workflows/ci.yml");
  await Bun.write(path, (await Bun.file(path).text()).replace('SANDBOX_TESTS: "1"', 'SANDBOX_TESTS: "2"'));
  const result = await ran($`bun ${WORKFLOWS}`.cwd(repo.dir).env(env));
  expect(result.exitCode).toBe(1);
  expect(result.text).toContain('holds "      SANDBOX_TESTS: \\"2\\""');
});

test.each([
  ["a command list", "apt-get update && apt-get install --yes sandbox"],
  ["a command named only at run time", "${{ matrix.install }}"],
])("a setup command holding %s is refused instead of written", async (fault, command) => {
  const repo = await repoWith(configWith([{ ...SANDBOX, setup: [command] }]));
  for (const args of [[], ["--write"]]) {
    const result = await ran($`bun ${WORKFLOWS} ${args}`.cwd(repo.dir).env(withoutPullRequestEvent()));
    expect(result.exitCode).toBe(args.length === 0 ? 1 : 2);
    expect(result.text).toContain(`extraTestJobs job sandbox setup command ${JSON.stringify(command)} holds ${fault}`);
  }
});

test.each(["checks", "changes", "static", "site", "docs", "unit", "e2e", "browser", "acquisition"])("an extra test job named %s is refused instead of replacing the written job", async (name) => {
  const repo = await repoWith(configWith([{ ...SANDBOX, name }]));
  const result = await ran($`bun ${WORKFLOWS}`.cwd(repo.dir).env(withoutPullRequestEvent()));
  expect(result.exitCode).toBe(1);
  expect(result.text).toContain(`extraTestJobs job ${name} takes`);
});

test("two extra test jobs with one name are refused instead of the second overwriting the first", async () => {
  const repo = await repoWith(configWith([SANDBOX, { name: "sandbox", run: "bun test" }]));
  const result = await ran($`bun ${WORKFLOWS}`.cwd(repo.dir).env(withoutPullRequestEvent()));
  expect(result.exitCode).toBe(2);
  expect(result.text).toContain("names a job twice");
});

const PUBLISH = {
  name: "publish",
  needs: ["sandbox"],
  testEnv: { PUBLISH_TOKEN: "${{ secrets.PUBLISH_TOKEN }}" },
  setup: ["npm install --global acme-publish@1.2.3"],
  run: "bunx acme-publish --pr",
};

const CiJobs = Schema.Struct({
  jobs: Schema.Record(Schema.String, Schema.Struct({
    needs: Schema.optionalKey(Schema.Union([Schema.String, Schema.Array(Schema.String)])),
    if: Schema.optionalKey(Schema.String),
    env: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
    steps: Schema.Array(Schema.Struct({
      id: Schema.optionalKey(Schema.String),
      run: Schema.optionalKey(Schema.String),
      env: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
    })),
  })),
});

const jobsOf = async (dir: string) => Schema.decodeUnknownSync(CiJobs)(await ciOf(dir)).jobs;

test("an extra test job that needs another generated job waits for changes and that job instead of running beside it", async () => {
  const repo = await repoWith(configWith([SANDBOX, PUBLISH]));
  const env = withoutPullRequestEvent();
  expect((await ran($`bun ${WORKFLOWS} --write`.cwd(repo.dir).env(env))).exitCode).toBe(0);
  const jobs = await jobsOf(repo.dir);
  expect(jobs["sandbox"]?.needs).toBe("changes");
  expect(jobs["sandbox"]?.steps.find((step) => step.id === "test")?.env).toBeUndefined();
  expect(jobs["publish"]?.needs).toEqual(["changes", "sandbox"]);
  expect(await ran($`bun ${WORKFLOWS}`.cwd(repo.dir).env(env))).toMatchObject({ exitCode: 0 });
});

test("a testEnv secret lands only on the test step instead of leaking to the job or the setup steps", async () => {
  const repo = await repoWith(configWith([SANDBOX, PUBLISH]));
  const env = withoutPullRequestEvent();
  expect((await ran($`bun ${WORKFLOWS} --write`.cwd(repo.dir).env(env))).exitCode).toBe(0);
  const jobs = await jobsOf(repo.dir);
  expect(jobs["publish"]?.env ?? {}).not.toHaveProperty("PUBLISH_TOKEN");
  expect(jobs["publish"]?.steps.find((step) => step.run === "npm install --global acme-publish@1.2.3")?.env).toBeUndefined();
  expect(jobs["publish"]?.steps.find((step) => step.id === "test")?.env).toEqual({ PUBLISH_TOKEN: "${{ secrets.PUBLISH_TOKEN }}" });
});

test.each([["unknown"], ["missing"]])("an extra test job that needs %s is refused instead of waiting for a job the set never writes", async (name) => {
  const repo = await repoWith(configWith([{ ...PUBLISH, needs: [name] }]));
  for (const args of [[], ["--write"]]) {
    const result = await ran($`bun ${WORKFLOWS} ${args}`.cwd(repo.dir).env(withoutPullRequestEvent()));
    expect(result.exitCode).toBe(args.length === 0 ? 1 : 2);
    expect(result.text).toContain(`extraTestJobs job publish needs ${name}, which is not a supported dependency`);
  }
});

test("an extra test job that needs itself is refused instead of writing a job that waits on itself", async () => {
  const repo = await repoWith(configWith([{ ...PUBLISH, needs: ["publish"] }]));
  const result = await ran($`bun ${WORKFLOWS}`.cwd(repo.dir).env(withoutPullRequestEvent()));
  expect(result.exitCode).toBe(1);
  expect(result.text).toContain("extraTestJobs job publish needs itself");
});

test("two extra test jobs that need each other are refused instead of writing a cycle", async () => {
  const repo = await repoWith(configWith([
    { ...SANDBOX, needs: ["publish"] },
    PUBLISH,
  ]));
  const result = await ran($`bun ${WORKFLOWS}`.cwd(repo.dir).env(withoutPullRequestEvent()));
  expect(result.exitCode).toBe(1);
  expect(result.text).toContain("which waits on itself");
});

test("an extra test job that lists one need twice is refused instead of writing it twice", async () => {
  const repo = await repoWith(configWith([{ ...PUBLISH, needs: ["sandbox", "sandbox"] }]));
  const result = await ran($`bun ${WORKFLOWS}`.cwd(repo.dir).env(withoutPullRequestEvent()));
  expect(result.exitCode).toBe(1);
  expect(result.text).toContain("extraTestJobs job publish needs sandbox twice");
});

const skipsFor = (jobs: Awaited<ReturnType<typeof jobsOf>>, outputs: Readonly<Record<string, string>>): string => {
  const env = jobs["checks"]?.steps.find((step) => step.run === "bunx checks-ci require-success")?.env;
  expect(env?.["SKIPS"]).toBeDefined();
  return evaluated(env?.["SKIPS"] ?? "", { needs: { changes: { outputs } } }).coerceString();
};

const gate = (results: Readonly<Record<string, { readonly result: string }>>, skips: string) =>
  ran($`bun ${CI} require-success`.env({ ...withoutPullRequestEvent(), RESULTS: JSON.stringify(results), SKIPS: skips }));

test("runAfterFailure publishes failed results instead of skipping, but never hides a failed test or runs after cancellation", async () => {
  const repo = await repoWith(configWith([SANDBOX, PUBLISH]));
  const env = withoutPullRequestEvent();
  expect((await ran($`bun ${WORKFLOWS} --write`.cwd(repo.dir).env(env))).exitCode).toBe(0);
  const baseline = await Bun.file(join(repo.dir, ".github/workflows/ci.yml")).text();
  const defaultJobs = await jobsOf(repo.dir);
  const full = { release: "false", "docs-only": "false", "tests-only": "false", browser: "true" };
  const contexts = { needs: { changes: { outputs: full } } };
  expect(jobRuns(defaultJobs["publish"]?.if ?? "", contexts, false)).toBe(false);

  await repo.write({ "checks.config.ts": configWith([SANDBOX, { ...PUBLISH, runAfterFailure: false }]) });
  expect((await ran($`bun ${WORKFLOWS} --write`.cwd(repo.dir).env(env))).exitCode).toBe(0);
  expect(await Bun.file(join(repo.dir, ".github/workflows/ci.yml")).text()).toBe(baseline);

  await repo.write({ "checks.config.ts": configWith([SANDBOX, { ...PUBLISH, runAfterFailure: true }]) });
  expect((await ran($`bun ${WORKFLOWS} --write`.cwd(repo.dir).env(env))).exitCode).toBe(0);
  const jobs = await jobsOf(repo.dir);
  const condition = jobs["publish"]?.if ?? "";
  expect(jobs["publish"]?.needs).toEqual(["changes", "sandbox"]);
  for (const result of ["success", "failure", "skipped"]) {
    expect(jobRuns(condition, { needs: { changes: { outputs: full }, sandbox: { result } } }, result === "success")).toBe(true);
  }
  expect(jobRuns(condition, contexts, false, true)).toBe(false);
  for (const key of ["release", "docs-only"]) {
    const outputs = { ...full, [key]: "true" };
    expect(jobRuns(condition, { needs: { changes: { outputs } } }, false)).toBe(false);
    const skipped = [...(key === "release" ? ["static"] : []), "unit", "e2e", "sandbox", "publish"];
    const expectedSkips = skipsFor(jobs, outputs);
    expect(expectedSkips.split(" ").sort()).toEqual([...skipped].sort());
    expect((await gate(Object.fromEntries(skipped.map((name) => [name, { result: "skipped" }])), expectedSkips)).exitCode).toBe(0);
  }
  const skips = skipsFor(jobs, full);
  expect(skips).toBe("");
  expect((await gate({ sandbox: { result: "failure" }, publish: { result: "success" } }, skips)).exitCode).toBe(1);
  expect((await gate({ sandbox: { result: "success" }, publish: { result: "skipped" } }, skips)).exitCode).toBe(1);
  expect((await gate({ sandbox: { result: "success" }, publish: { result: "success" } }, skips)).exitCode).toBe(0);
  expect((await ran($`bun ${WORKFLOWS}`.cwd(repo.dir).env(env))).exitCode).toBe(0);
}, 30_000);

test.each(["site", "browser", "native"])("a need on %s is refused instead of failing checks when a site build job skips", async (name) => {
  const repo = await repoWith(undefined);
  const env = withoutPullRequestEvent();
  const written = await ran($`bun ${WORKFLOWS} --write --pages acme --domain acme.example --production acme/acme.example`.cwd(repo.dir).env(env));
  expect(written.exitCode, written.text).toBe(0);
  if (name === "native") {
    await repo.write({
      ".github/workflows/ci.yml": "name: ci\non: pull_request\njobs:\n  native:\n    needs: site\n    runs-on: ubuntu-latest\n    steps:\n      - id: test\n        run: bun run native\n",
    });
  }
  for (const runAfterFailure of [false, true]) {
    await repo.write({ "checks.config.ts": configWith([{ ...PUBLISH, needs: [name], runAfterFailure }]) });
    for (const args of [[], ["--write"]]) {
      const result = await ran($`bun ${WORKFLOWS} ${args}`.cwd(repo.dir).env(env));
      expect(result.exitCode, result.text).toBe(args.length === 0 ? 1 : 2);
      expect(result.text).toContain(`extraTestJobs job publish needs ${name}, which is not a supported dependency`);
    }
  }
}, 30_000);
