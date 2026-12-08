import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { Schema } from "effect";
import { acquisitionFailed, Annotations, Job, retryPlan, unassigned, type Job as JobRecord } from "../../../../src/delivery/ci/acquisition.ts";
import { failedPairs } from "../../../../src/delivery/ci/require-success.ts";
import { retryablesOf, retryableWord, type Retryable } from "../../../../src/delivery/retry-jobs.ts";

const FIXTURES = new URL("../../../fixtures/acquisition/", import.meta.url);

const fixture = (name: string): unknown => JSON.parse(readFileSync(new URL(name, FIXTURES), "utf8"));

const jobOf = (id: number): JobRecord => Schema.decodeUnknownSync(Job)(fixture(`job-${id}.json`));

const messagesOf = (id: number): readonly string[] => Schema.decodeUnknownSync(Annotations)(fixture(`annotations-${id}.json`)).map(({ message }) => message);

const lostOf = (job: JobRecord): boolean => unassigned(job) && acquisitionFailed(job, messagesOf(job.id));

const MACOS_LOST = 147518089092;
const MACOS_LOST_AGAIN = 147535436677;
const MACOS_PASSED = 147550079913;
const UNIT_FAILED = 146044332919;
const ASSIGNED_THEN_CANCELLED = 146044332986;
const NEVER_QUEUED = 146045540635;

const read = (words: string): readonly Retryable[] => {
  const retryables = retryablesOf(words);
  if (typeof retryables === "string") throw new Error(`${retryables} does not read as a jobs word`);
  return retryables;
};

const ORC = read("unit e2e/2 compiled-macos compiled-windows herdr-app");

const passed = (name: string): JobRecord => ({ id: 1, name, status: "completed", conclusion: "success", runner_id: 7, steps: [{}] });

const skipped = (name: string): JobRecord => ({ id: 2, name, status: "completed", conclusion: "skipped", runner_id: null, steps: [] });

const renamed = (job: JobRecord, name: string): JobRecord => ({ ...job, name });

const RETRIES = ["unit", "e2e", "compiled-macos", "compiled-windows", "herdr-app"];

const gate = (results: Readonly<Record<string, string>>): readonly string[] =>
  failedPairs(Object.entries(results).map(([name, result]) => `${name}=${result}`), new Set(), RETRIES);

test("the hosted acquisition cancellations GitHub reported, with runner 0 and no steps, are not read as lost runners fails", () => {
  expect(lostOf(jobOf(MACOS_LOST))).toBe(true);
  expect(lostOf(jobOf(MACOS_LOST_AGAIN))).toBe(true);
});

test("a failed test, a cancellation after a runner took the job, a concurrency cancellation and a passed job read as lost runners fails", () => {
  expect(lostOf(jobOf(UNIT_FAILED))).toBe(false);
  expect(lostOf(jobOf(ASSIGNED_THEN_CANCELLED))).toBe(false);
  expect(lostOf(jobOf(NEVER_QUEUED))).toBe(false);
  expect(lostOf(jobOf(MACOS_PASSED))).toBe(false);
});

test("a job with runner 0 and no steps but without the hosted acquisition annotation runs again fails", () => {
  expect(acquisitionFailed(jobOf(MACOS_LOST), [])).toBe(false);
  expect(acquisitionFailed(jobOf(MACOS_LOST), messagesOf(ASSIGNED_THEN_CANCELLED))).toBe(false);
});

test("an acquisition cancellation that is not retried, or a retry that passes yet leaves checks red, fails", () => {
  const plan = retryPlan(ORC, [passed("unit"), passed("e2e (1)"), passed("e2e (2)"), jobOf(MACOS_LOST), passed("compiled-windows"), passed("herdr-app")], lostOf);
  expect(plan).toEqual({ retry: ["compiled-macos"], shards: {} });
  expect(gate({ unit: "success", e2e: "success", "compiled-macos": "cancelled", acquisition: "success", "unit-retry": "skipped", "e2e-retry": "skipped", "compiled-macos-retry": "success" })).toEqual([]);
});

test("a failed test that runs again, or leaves checks green, fails", () => {
  const plan = retryPlan(ORC, [renamed(jobOf(UNIT_FAILED), "unit"), passed("compiled-macos")], lostOf);
  expect(plan.retry).toEqual([]);
  expect(gate({ unit: "failure", "compiled-macos": "success", acquisition: "skipped", "unit-retry": "skipped", "compiled-macos-retry": "skipped" })).toEqual(["unit=failure"]);
});

test("a cancellation after a runner took the job that runs again, or leaves checks green, fails", () => {
  const plan = retryPlan(ORC, [passed("unit"), renamed(jobOf(ASSIGNED_THEN_CANCELLED), "herdr-app")], lostOf);
  expect(plan.retry).toEqual([]);
  expect(gate({ unit: "success", "herdr-app": "cancelled", acquisition: "success", "unit-retry": "skipped" })).toEqual(["herdr-app=cancelled"]);
});

test("a failed retry, or a retry that lost its runner too, that leaves checks green fails", () => {
  expect(gate({ "compiled-macos": "cancelled", acquisition: "success", "compiled-macos-retry": "failure" })).toEqual(["compiled-macos=cancelled", "compiled-macos-retry=failure"]);
  expect(gate({ "compiled-macos": "cancelled", acquisition: "success", "compiled-macos-retry": "cancelled" })).toEqual(["compiled-macos=cancelled", "compiled-macos-retry=cancelled"]);
});

test("a failed acquisition job, or a retry success that excuses a job the gate retries nothing for, leaves checks green fails", () => {
  expect(gate({ "compiled-macos": "cancelled", acquisition: "failure", "compiled-macos-retry": "skipped" })).toEqual(["compiled-macos=cancelled", "acquisition=failure"]);
  expect(failedPairs(["static=cancelled", "static-retry=success"], new Set(), RETRIES)).toEqual(["static=cancelled"]);
});

test("a sharded job that runs every shard again after one shard lost its runner, or runs again after another shard failed, fails", () => {
  const lostShard = renamed(jobOf(MACOS_LOST), "e2e (2)");
  expect(retryPlan(ORC, [passed("e2e (1)"), lostShard], lostOf)).toEqual({ retry: ["e2e"], shards: { e2e: [2] } });
  expect(retryPlan(ORC, [{ ...passed("e2e (1)"), conclusion: "failure" }, lostShard], lostOf).retry).toEqual([]);
});

test("a job skipped because the job it waits for lost its runner that does not run again, or one skipped after a failure that does, fails", () => {
  const waiting = read("build package:build");
  expect(retryPlan(waiting, [renamed(jobOf(MACOS_LOST), "build"), skipped("package")], lostOf).retry).toEqual(["build", "package"]);
  expect(retryPlan(waiting, [renamed(jobOf(UNIT_FAILED), "build"), skipped("package")], lostOf).retry).toEqual([]);
  expect(retryPlan(read("e2e/2 report:e2e"), [renamed(jobOf(MACOS_LOST), "e2e (1)"), passed("e2e (2)"), skipped("report")], lostOf)).toEqual({ retry: ["e2e", "report"], shards: { e2e: [1] } });
});

test("a job skipped after one job it waits for failed that runs again because another job it waits for lost its runner fails", () => {
  const waiting = read("build compiled-macos report:build,compiled-macos");
  const macosLost = renamed(jobOf(MACOS_LOST), "compiled-macos");
  expect(retryPlan(waiting, [renamed(jobOf(UNIT_FAILED), "build"), macosLost, skipped("report")], lostOf).retry).toEqual(["compiled-macos"]);
  expect(retryPlan(waiting, [passed("build"), macosLost, skipped("report")], lostOf).retry).toEqual(["compiled-macos", "report"]);
});

test("a jobs word that reads back as another job, shard count or wait list fails", () => {
  const retryables = [{ name: "unit", shards: undefined, waits: [] }, { name: "e2e", shards: 3, waits: [] }, { name: "package", shards: undefined, waits: ["build", "e2e"] }];
  expect(retryablesOf(retryables.map(retryableWord).join(" "))).toEqual(retryables);
  expect(retryablesOf("unit e2e/x")).toBe("e2e/x");
});
