import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { type StubApi, apiEnv, runCi, startStubApi, useScratch } from "../../lib/ci-command.ts";

const MAIN = "acquisition";
const REPO = "/gh/repos/owner/site";
const RUN = "48077898917";
const JOBS_PAGE = (page: number) => `${REPO}/actions/runs/${RUN}/attempts/1/jobs?per_page=100&page=${page}`;
const FIXTURES = new URL("../../../fixtures/acquisition/", import.meta.url);

const fixture = (name: string): unknown => JSON.parse(readFileSync(new URL(name, FIXTURES), "utf8"));

const named = (id: number, name: string): unknown => Object.assign({}, fixture(`job-${id}.json`), { name });

const passed = (id: number, name: string) => ({ id, name, status: "completed", conclusion: "success", runner_id: 7, steps: [{ name: "test" }] });

const scratch = useScratch("acquisition");
let stub: StubApi | undefined;

afterEach(async () => {
  await stub?.stop();
});

function plan(jobs: readonly unknown[], words: string) {
  const started = startStubApi((method, path) => {
    if (method !== "GET") return undefined;
    if (path === JOBS_PAGE(1)) return { status: 200, body: { total_count: jobs.length, jobs } };
    const annotations = /^\/gh\/repos\/owner\/site\/check-runs\/(\d+)\/annotations\?per_page=100$/.exec(path);
    return annotations === null ? undefined : { status: 200, body: fixture(`annotations-${annotations[1]}.json`) };
  });
  stub = started;
  return runCi(MAIN, [], { ...apiEnv(started, scratch.at("output")), GITHUB_RUN_ID: RUN, GITHUB_RUN_ATTEMPT: "1", JOBS: words });
}

const reads = () => (stub?.requests ?? []).map(({ path }) => path);

test("acquisition that does not name the macOS job GitHub cancelled before a hosted runner took it fails", async () => {
  const ran = await plan([passed(1, "unit"), fixture("job-147518089092.json"), passed(2, "compiled-windows")], "unit compiled-macos compiled-windows");
  expect(ran).toMatchObject({ exitCode: 0 });
  expect(ran.stdout).toContain("compiled-macos lost its runner before any step ran");
  expect(scratch.read("output")).toBe('retry=["compiled-macos"]\n');
  expect(reads()).toEqual([JOBS_PAGE(1), `${REPO}/check-runs/147518089092/annotations?per_page=100`]);
});

test("acquisition that names a failed test, a job cancelled after its runner took it, or a job cancelled without the acquisition annotation fails", async () => {
  const jobs = [fixture("job-146044332919.json"), fixture("job-146044332986.json"), fixture("job-146045540635.json")];
  const ran = await plan(jobs, "unit herdr-app qase");
  expect(ran).toMatchObject({ exitCode: 0, stdout: "no job lost its runner, so no job runs again\n" });
  expect(scratch.read("output")).toBe("retry=[]\n");
});

test("acquisition that runs every shard again, or leaves out a job that skipped because its shard lost a runner, fails", async () => {
  const ran = await plan([passed(1, "e2e (1)"), named(147518089092, "e2e (2)"), { id: 3, name: "report", status: "completed", conclusion: "skipped", runner_id: null, steps: [] }], "e2e/2 report:e2e");
  expect(ran).toMatchObject({ exitCode: 0 });
  expect(scratch.read("output")).toBe('retry=["e2e","report"]\ne2e-shards=[2]\n');
});

test("acquisition that reads only the first page of a run with more than 100 jobs fails", async () => {
  const first = Array.from({ length: 100 }, (_, index) => passed(index + 10, `job-${index}`));
  const started = startStubApi((method, path) => {
    if (path === JOBS_PAGE(1)) return { status: 200, body: { jobs: first } };
    if (path === JOBS_PAGE(2)) return { status: 200, body: { jobs: [fixture("job-147518089092.json")] } };
    if (path === `${REPO}/check-runs/147518089092/annotations?per_page=100`) return { status: 200, body: fixture("annotations-147518089092.json") };
    return method === "GET" ? undefined : { status: 405, body: { message: "acquisition only reads" } };
  });
  stub = started;
  const ran = await runCi(MAIN, [], { ...apiEnv(started, scratch.at("output")), GITHUB_RUN_ID: RUN, GITHUB_RUN_ATTEMPT: "1", JOBS: "compiled-macos" });
  expect(ran).toMatchObject({ exitCode: 0 });
  expect(scratch.read("output")).toBe('retry=["compiled-macos"]\n');
});

test("acquisition that names no job, instead of failing, when GitHub refuses the annotations read fails", async () => {
  const started = startStubApi((method, path) => (path === JOBS_PAGE(1) ? { status: 200, body: { jobs: [fixture("job-147518089092.json")] } } : { status: 403, body: { message: "Resource not accessible by integration" } }));
  stub = started;
  const ran = await runCi(MAIN, [], { ...apiEnv(started, scratch.at("output")), GITHUB_RUN_ID: RUN, GITHUB_RUN_ATTEMPT: "1", JOBS: "compiled-macos" });
  expect(ran.exitCode).not.toBe(0);
  expect(scratch.read("output")).toBe("");
});

test("acquisition that reads a malformed jobs word as a job fails", async () => {
  const ran = await plan([], "unit e2e/x");
  expect(ran.exitCode).not.toBe(0);
  expect(ran.stdout).toContain("acquisition cannot read e2e/x in jobs");
  expect(reads()).toEqual([]);
});
