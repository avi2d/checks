import { expect, test } from "bun:test";
import { Effect } from "effect";
import { NO_CALLER_OPTIONS } from "../../../src/delivery/caller-options.ts";
import { DEFAULT_CI_JOBS } from "../../../src/delivery/ci-jobs.ts";
import { callerSetOf, type CallerSet } from "../../../src/delivery/site-names.ts";
import { isRecord } from "../../../src/delivery/workflow-references.ts";
import { requiredSet } from "../../../src/delivery/workflow-set.ts";
import { EXPRESSION, jobRuns, type Plain } from "../../lib/workflow-expressions.ts";

const CODE: CallerSet = { kind: "code", ci: DEFAULT_CI_JOBS.code, options: NO_CALLER_OPTIONS };

const ciText = (set: CallerSet): string => requiredSet(set, false).find((file) => file.name === "ci.yml")?.text ?? "no ci.yml";

const ciDocument = (set: CallerSet): Record<string, unknown> => {
  const document: unknown = Bun.YAML.parse(ciText(set));
  return isRecord(document) ? document : {};
};

const ciJobs = (set: CallerSet): Record<string, Record<string, unknown>> => {
  const jobs = ciDocument(set)["jobs"];
  return isRecord(jobs) ? Object.fromEntries(Object.entries(jobs).flatMap(([name, job]) => (isRecord(job) ? [[name, job]] : []))) : {};
};

const stepsOf = (job: Record<string, unknown>): readonly Record<string, unknown>[] => {
  const steps = job["steps"];
  return Array.isArray(steps) ? steps.filter(isRecord) : [];
};

const faultOfCi = (document: unknown): string =>
  Effect.runSync(Effect.flip(callerSetOf([{ path: ".github/workflows/ci.yml", document, text: JSON.stringify(document) }], {}, "checks-workflows --write", false, false, false, false, false))).message;

const FULL_CHANGES = { release: "false", "docs-only": "false", "tests-only": "false" };

const retryRuns = (job: Record<string, unknown> | undefined, retry: string, needs: Readonly<Record<string, Plain>> = {}, changes: Readonly<Record<string, string>> = FULL_CHANGES): boolean =>
  jobRuns(typeof job?.["if"] === "string" ? job["if"] : "no if", { needs: { acquisition: { result: "success", outputs: { retry } }, changes: { result: "success", outputs: changes }, ...needs } }, false);

test("the acquisition job runs when a test job is cancelled, and not when every test job finished or the whole run was cancelled by a newer push", () => {
  const job = ciJobs(CODE)["acquisition"];
  const condition = typeof job?.["if"] === "string" ? job["if"] : "no if";
  const results = (unit: string, e2e: string) => ({ needs: { unit: { result: unit }, e2e: { result: e2e } } });
  expect(job).toMatchObject({ needs: ["unit", "e2e"], "timeout-minutes": 5, permissions: { contents: "read", actions: "read", checks: "read" } });
  expect(stepsOf(job ?? {})).toContainEqual(expect.objectContaining({ id: "plan", run: "bunx checks-ci acquisition", env: expect.objectContaining({ JOBS: "unit e2e" }) }));
  expect(jobRuns(condition, results("cancelled", "success"), false)).toBe(true);
  expect(jobRuns(condition, results("success", "failure"), false)).toBe(false);
  expect(jobRuns(condition, results("cancelled", "cancelled"), false, true)).toBe(false);
});

test("a retry job runs only when the acquisition job names its own job and the job it repeats would run, so a retry of another job's loss or of a release run fails", () => {
  const jobs = ciJobs(CODE);
  expect(jobs["unit-retry"]).toMatchObject({ needs: ["acquisition", "changes"], "runs-on": jobs["unit"]?.["runs-on"], steps: jobs["unit"]?.["steps"] });
  expect(retryRuns(jobs["unit-retry"], '["unit"]')).toBe(true);
  expect(retryRuns(jobs["unit-retry"], '["e2e"]')).toBe(false);
  expect(retryRuns(jobs["unit-retry"], "[]")).toBe(false);
  expect(retryRuns(jobs["unit-retry"], '["unit"]', {}, { ...FULL_CHANGES, release: "true" })).toBe(false);
  const gate = stepsOf(jobs["checks"] ?? {}).find((step) => step["run"] === "bunx checks-ci require-success");
  expect(gate?.["env"]).toMatchObject({ RETRIES: "unit e2e" });
});

test("a retry of a job that waits for another runs after that job passed or its retry passed, and not after it or its retry fails, and a sharded retry runs only the shards the acquisition job names", () => {
  const set: CallerSet = { ...CODE, testTierShards: { e2e: 2 }, extraTestJobs: [{ name: "publish", run: "bunx publish" }, { name: "report", run: "bunx report", needs: ["publish"] }] };
  const jobs = ciJobs(set);
  expect(stepsOf(jobs["acquisition"] ?? {}).find((step) => step["id"] === "plan")?.["env"]).toMatchObject({ JOBS: "unit e2e/2 publish report:publish" });
  expect(jobs["acquisition"]?.["outputs"]).toMatchObject({ "e2e-shards": EXPRESSION + "{{ steps.plan.outputs.e2e-shards || '[]' }}" });
  expect(jobs["e2e-retry"]?.["strategy"]).toEqual({ "fail-fast": false, matrix: { shard: EXPRESSION + "{{ fromJSON(needs.acquisition.outputs.e2e-shards) }}" } });
  expect(jobs["report-retry"]?.["needs"]).toEqual(["acquisition", "changes", "publish", "publish-retry"]);
  const report = (publish: string, publishRetry: string, retry = '["publish","report"]') =>
    retryRuns(jobs["report-retry"], retry, { publish: { result: publish }, "publish-retry": { result: publishRetry } });
  expect(report("cancelled", "success")).toBe(true);
  expect(report("success", "skipped", '["report"]')).toBe(true);
  expect(report("cancelled", "failure")).toBe(false);
  expect(report("cancelled", "cancelled")).toBe(false);
  expect(report("failure", "skipped")).toBe(false);
});

test("a retry of a job that waits for static and a lost test job runs after static failed, or after its other test job failed, fails", () => {
  const set: CallerSet = { ...CODE, extraTestJobs: [{ name: "report", run: "bunx report", needs: ["static", "unit", "e2e"] }] };
  const jobs = ciJobs(set);
  const report = (staticResult: string, e2e: string) =>
    retryRuns(jobs["report-retry"], '["unit","report"]', { static: { result: staticResult }, unit: { result: "cancelled" }, "unit-retry": { result: "success" }, e2e: { result: e2e }, "e2e-retry": { result: "skipped" } });
  expect(report("success", "success")).toBe(true);
  expect(report("failure", "success")).toBe(false);
  expect(report("success", "failure")).toBe(false);
});

test("a held ci.yml test job named as another test job's retry is refused instead of clashing with the written retry job", () => {
  const document = ciDocument(CODE);
  const jobs = ciJobs(CODE);
  const clash = { ...document, jobs: { ...jobs, "unit-retry": { ...jobs["unit"], needs: "unit" } } };
  expect(faultOfCi(clash)).toBe(".github/workflows/ci.yml holds test job unit-retry, which takes the name of the job that runs unit again after GitHub cancels it before a runner takes it, so rename it");
});
