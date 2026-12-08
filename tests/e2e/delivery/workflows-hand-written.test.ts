import { $ } from "bun";
import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { withoutPullRequestEvent } from "../../lib/env.ts";
import { CHECKOUT, fixtureRepos, ran, type FixtureRepo, type Ran } from "../lib/fixture-repo.ts";

const SCRIPT = join(CHECKOUT, "src", "delivery", "workflows.ts");
const WIRING = join(CHECKOUT, "src", "delivery", "ci-wiring.ts");
const PLAIN_STEPS = join(CHECKOUT, "src", "delivery", "plain-steps.ts");
const FLEET_BUN_VERSION = (await readFile(join(CHECKOUT, ".bun-version"), "utf8")).trim();
const open = fixtureRepos("checks-workflows-hand-written-");

const manifest = (): string => JSON.stringify({ name: "acme", scripts: { lint: "oxlint", build: "tsc", typecheck: "tsc --noEmit", test: "bun test" } });

const env = () => ({ ...withoutPullRequestEvent(), GITHUB_REPOSITORY: "acme/acme" });

const workflows = (repo: FixtureRepo, args: readonly string[] = []): Promise<Ran> => ran($`bun ${SCRIPT} ${args}`.cwd(repo.dir).env(env()));

const text = async (repo: FixtureRepo, name: string): Promise<string> => readFile(join(repo.dir, ".github", "workflows", name), "utf8");

const gatesOver = async (repo: FixtureRepo): Promise<readonly (readonly [string, number, string])[]> =>
  Promise.all(
    [["plain-steps", PLAIN_STEPS], ["workflows", SCRIPT], ["ci-wiring", WIRING]].map(async ([gate = "", script = ""]) => {
      const { exitCode, text: output } = await ran($`bun ${script}`.cwd(repo.dir).env(env()));
      return [gate, exitCode, exitCode === 0 ? "" : output] as const;
    }),
  );

const QASE_WORKFLOW = "name: qase\non:\n  workflow_run:\n    workflows: [ci]\n    types: [completed]\npermissions:\n  contents: read\njobs:\n  report:\n    runs-on: ubuntu-latest\n    timeout-minutes: 10\n    steps:\n      - run: echo report\n";

const handWritten = (names: readonly string[]): string => `export default { workflows: { handWrittenFiles: ${JSON.stringify(names)} } };\n`;

test("a hand-written workflow is refused until handWrittenFiles lists it, then every gate passes and --write keeps it instead of deleting it", async () => {
  const repo = await open({ "package.json": manifest(), ".bun-version": FLEET_BUN_VERSION + "\n", "CHANGELOG.md": "# Changelog\n" });
  await repo.commit("start");
  expect((await workflows(repo, ["--write"])).exitCode).toBe(0);
  await repo.write({ ".github/workflows/qase.yml": QASE_WORKFLOW });
  await repo.commit("ci: add the qase report");
  const unlisted = await workflows(repo);
  expect(unlisted.exitCode).toBe(1);
  expect(unlisted.text).toContain("  .github/workflows/qase.yml: no file of the set, so delete it\n");

  await repo.write({ "checks.config.ts": handWritten(["qase.yml"]) });
  await repo.commit("ci: keep the qase report");
  expect(await gatesOver(repo)).toEqual([["plain-steps", 0, ""], ["workflows", 0, ""], ["ci-wiring", 0, ""]]);
  expect((await workflows(repo, ["--write"])).exitCode).toBe(0);
  expect(await text(repo, "qase.yml")).toBe(QASE_WORKFLOW);
}, 60_000);

test("handWrittenFiles naming a file the set writes is refused, so a project cannot replace the kit's ci.yml or let --write skip it", async () => {
  const repo = await open({ "package.json": manifest(), "checks.config.ts": handWritten(["qase.yml", "ci.yml"]) });
  await repo.commit("start");
  const refusal = "workflows: checks.config.ts key workflows.handWrittenFiles names ci.yml, which checks-workflows writes, so remove it from the list\n";
  expect(await workflows(repo, ["--write"])).toEqual({ exitCode: 2, text: refusal });
  expect(await Bun.file(join(repo.dir, ".github", "workflows", "ci.yml")).exists()).toBe(false);
  await repo.write({ "checks.config.ts": handWritten([]) });
  expect((await workflows(repo, ["--write"])).exitCode).toBe(0);
  await repo.write({ "checks.config.ts": handWritten(["qase.yml", "ci.yml"]) });
  const checked = await workflows(repo);
  expect(checked.exitCode).toBe(1);
  expect(checked.text).toContain(refusal);
});
