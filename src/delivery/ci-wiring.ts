#!/usr/bin/env bun
import { Config, Console, Effect, FileSystem, Path, Schema } from "effect";
import { defaultBranch, git } from "../core/git.ts";
import { runMain } from "../core/main.ts";
import { decodeMutationShardCount, loadSettings, settingLocation } from "../core/settings.ts";
import { ENTRY_POINT, KIT_GATES, type KitGate } from "../core/gates.ts";
import { findBunPinFaults, formatBunPinReport, readBunPinPolicy } from "./bun-pin.ts";
import { RELEASE_TEST_RUN } from "./ci-jobs.ts";
import { findLongJobs, formatLongJobReport } from "./job-timeout.ts";
import { readScheduleFiles, readShellFiles, runsBin } from "./mutation-job.ts";
import { findHandRolledMutation, formatHandRolledReport, isWrittenMutation, MUTATION_PATH, type MutationCalls } from "./mutation-workflow.ts";
import { mutationWorkflow } from "./full-set/mutation.ts";
import { findScheduledReleases, formatScheduleReport, isBinIn, RELEASE_PREPARATION_BINS } from "./release-schedule.ts";
import { CHANGELOG, committedChangelog } from "./release-changelog.ts";
import { findRunnerFaults, formatRunnerReport, jobRuns, readRunnerConfig } from "./runner-policy.ts";
import { findScheduledRuns, formatScheduledRunReport } from "./schedule-policy.ts";
import { invokes, mentions, plainCommand, type Command } from "./shell-command.ts";
import { callerInputsOf, callerSetOf, type CallerSet } from "./site-names.ts";
import { scheduledFlakeOf, type KeptFiles } from "./workflow-set.ts";
import { countOf, heldDifferences, readActionFiles } from "./held-set.ts";
import { findMissingWorkflows, formatMissingReport, isRecord, localUses, names, skippedBy, switchedOff, workflowJobs, type Workflow } from "./workflow-references.ts";

export { BunPinError, findBunPinFaults, formatBunPinReport } from "./bun-pin.ts";
export type { BunPinFault, BunPinPolicy } from "./bun-pin.ts";

export type { Command };

export type Gate = {
  readonly command: string;
  readonly words: Command;
  readonly alternatives: readonly Command[];
  readonly partition: readonly SplitTier[];
};

export type Declaration = {
  readonly gates: readonly Gate[];
  readonly defaultBranch: string;
  readonly lintGates: readonly KitGate[];
};

export type BlockedInvocation = {
  readonly location: string;
  readonly blocker: string;
};

export type Gap = {
  readonly gate: string;
  readonly entryPoint?: string;
  readonly blocked: readonly BlockedInvocation[];
};

export type Visibility = "private" | "public" | "unknown";

type RunStep = {
  readonly location: string;
  readonly blocker: string | undefined;
  readonly script: string;
  readonly testTier: SplitTier | undefined;
};

type Trigger = (workflow: Workflow) => string | undefined;

export class WiringError extends Schema.TaggedError<WiringError>()("WiringError", {
  message: Schema.String,
}) {}

const WORKFLOWS = ".github/workflows";
const SCRIPTED = ["lint", "build", "typecheck", "test"];
const WHOLE_SUITE = "bun run test";
const SPLIT_TIERS = ["unit", "e2e"] as const;
type SplitTier = (typeof SPLIT_TIERS)[number];
const testScript = (tier: SplitTier): string => `test:${tier}`;
const BUILT_TREE = "git diff --exit-code";
const TITLE_LINT = "bunx checks-commit-title";
// The gate holds until every consumer migrates, so the direct commitlint call still counts.
// The kit calls its own file through bun, since bunx never resolves the working tree.
const TITLE_CALLS = ["bun src/delivery/commit-title.ts", "./node_modules/.bin/commitlint"];
const ScriptsManifest = Schema.Struct({
  scripts: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  private: Schema.optionalKey(Schema.Boolean),
});
// Without these a pull_request workflow never sees the commits a pull request pushes.
const GATING_TYPES = ["opened", "synchronize"];
const EventRepository = Schema.fromJsonString(Schema.Struct({ repository: Schema.Struct({ private: Schema.Boolean }) }));

// Last match wins, as GitHub evaluates a branch filter, so one match anywhere is not enough.
function selects(patterns: readonly string[], branch: string): boolean {
  let selected = false;
  for (const pattern of patterns) {
    const excludes = pattern.startsWith("!");
    if (new Bun.Glob(excludes ? pattern.slice(1) : pattern).match(branch)) selected = !excludes;
  }
  return selected;
}

const pullRequestTrigger = (branch: string): Trigger => (workflow) => {
  const on = isRecord(workflow.document) ? workflow.document["on"] : undefined;
  const events = isRecord(on) ? Object.keys(on) : (names(on) ?? []);
  if (!events.includes("pull_request")) return `${workflow.path} does not trigger on pull_request`;

  const filters = isRecord(on) ? on["pull_request"] : undefined;
  if (!isRecord(filters)) return undefined;
  const branches = names(filters["branches"]);
  if (branches !== undefined && !selects(branches, branch)) {
    return `${workflow.path} limits pull_request to branches other than ${branch}`;
  }
  const ignored = names(filters["branches-ignore"]);
  if (ignored?.some((pattern) => new Bun.Glob(pattern).match(branch)) === true) {
    return `${workflow.path} ignores pull_request to ${branch}`;
  }
  if (filters["paths"] !== undefined || filters["paths-ignore"] !== undefined) {
    return `${workflow.path} filters pull_request by paths, so some pull requests skip the gate`;
  }
  const types = names(filters["types"]);
  const missing = types === undefined ? [] : GATING_TYPES.filter((type) => !types.includes(type));
  if (missing.length > 0) return `${workflow.path} limits pull_request to types without ${missing.join(", ")}`;
  return undefined;
};

function literalTestTier(...scopes: readonly unknown[]): SplitTier | undefined {
  const scope = scopes.find((env) => isRecord(env) && Object.hasOwn(env, "TEST_TIER"));
  return isRecord(scope) ? SPLIT_TIERS.find((tier) => scope["TEST_TIER"] === tier) : undefined;
}

function runSteps(workflows: readonly Workflow[], trigger: Trigger): readonly RunStep[] {
  const documents = new Map(workflows.map((workflow) => [workflow.path, workflow.document]));
  const steps: RunStep[] = [];

  const visit = (
    document: unknown,
    location: string,
    blocker: string | undefined,
    walked: readonly string[],
  ): void => {
    if (!isRecord(document) || !isRecord(document["jobs"])) return;
    const jobs = document["jobs"];
    for (const [id, job] of Object.entries(jobs)) {
      if (!isRecord(job)) continue;
      const jobLocation = `${location} job ${id}`;
      const skipped = skippedBy(jobs, id, []);
      const jobBlocker =
        blocker ??
        switchedOff(job, `job ${id}`) ??
        (skipped === undefined ? undefined : `job ${id} needs a job that never runs: ${skipped}`);
      const called = localUses(job["uses"]);
      if (called !== undefined && !walked.includes(called)) {
        visit(documents.get(called), `${jobLocation} > ${called}`, jobBlocker, [...walked, called]);
      }
      const jobSteps = job["steps"];
      if (!Array.isArray(jobSteps)) continue;
      jobSteps.forEach((step: unknown, index) => {
        if (!isRecord(step) || typeof step["run"] !== "string") return;
        steps.push({
          location: `${jobLocation} step ${index + 1}`,
          blocker: jobBlocker ?? switchedOff(step, "the step"),
          script: step["run"],
          testTier: literalTestTier(step["env"], job["env"], document["env"]),
        });
      });
    }
  };

  for (const workflow of workflows) {
    visit(workflow.document, workflow.path, trigger(workflow), [workflow.path]);
  }
  return steps;
}

function entryPointCommand(gate: Command, lintGates: readonly KitGate[]): Command | undefined {
  const index = gate.findIndex((word) => lintGates.some((kitGate) => kitGate.bin === word));
  return index === -1 ? undefined : [...gate.slice(0, index), ENTRY_POINT.bin];
}

type Invocation = Pick<RunStep, "location" | "blocker">;

type GateCall = { readonly command: string; readonly words: Command; readonly testTier?: SplitTier };

function invocations(commands: readonly GateCall[], steps: readonly RunStep[]): readonly Invocation[] {
  return steps.flatMap(({ location, blocker, script, testTier }) => {
    const candidates = commands.filter((call) => call.testTier === undefined || call.testTier === testTier);
    const plain = plainCommand(script);
    if (candidates.some(({ words }) => invokes(plain, words))) return [{ location, blocker }];
    const mentioned = candidates.find(({ words }) => mentions(script, words));
    if (mentioned === undefined) return [];
    const alone = `the step runs more than ${mentioned.command}; give it its own step with nothing else in it`;
    return [{ location, blocker: blocker ?? alone }];
  });
}

const runsUnblocked = (invoking: readonly Invocation[]): boolean => invoking.some((step) => step.blocker === undefined);

function tierCalls(tier: SplitTier): readonly GateCall[] {
  const script = `bun run ${testScript(tier)}`;
  return [
    { command: script, words: script.split(" ") },
    { command: RELEASE_TEST_RUN, words: RELEASE_TEST_RUN.split(" "), testTier: tier },
  ];
}

function gapsAmong(gates: readonly Gate[], steps: readonly RunStep[], lintGates: readonly KitGate[]): readonly Gap[] {
  return gates.flatMap((gate) => {
    const entryPoint = entryPointCommand(gate.words, lintGates);
    const commands = [
      { command: gate.command, words: gate.words },
      ...gate.alternatives.map((words) => ({ command: gate.command, words })),
      ...(entryPoint === undefined ? [] : [{ command: entryPoint.join(" "), words: entryPoint }]),
    ];
    const invoking = invocations(commands, steps);
    const parts = gate.partition.map((tier) => invocations(tierCalls(tier), steps));
    if (runsUnblocked(invoking) || (parts.length > 0 && parts.every(runsUnblocked))) return [];
    const blocked = [...invoking, ...parts.flat()].flatMap(({ location, blocker }) =>
      blocker === undefined ? [] : [{ location, blocker }],
    );
    return [{ gate: gate.command, ...(entryPoint === undefined ? {} : { entryPoint: entryPoint.join(" ") }), blocked }];
  });
}

export function findGaps(declaration: Declaration, workflows: readonly Workflow[]): readonly Gap[] {
  return gapsAmong(declaration.gates, runSteps(workflows, pullRequestTrigger(declaration.defaultBranch)), declaration.lintGates);
}

function gapLines(gaps: readonly Gap[]): readonly string[] {
  const lines: string[] = [];
  for (const gap of gaps) {
    lines.push(`  ${gap.gate}`);
    if (gap.blocked.length === 0) {
      lines.push(gap.entryPoint === undefined ? "    no run step invokes it" : `    no run step invokes it or ${gap.entryPoint}`);
    }
    for (const { location, blocker } of gap.blocked) lines.push(`    ${location}: ${blocker}`);
  }
  return lines;
}

export function formatReport(declaration: Declaration, gaps: readonly Gap[]): string {
  const target = `pull requests to ${declaration.defaultBranch}`;
  if (gaps.length === 0) return `ci-wiring: ${declaration.gates.length} gate(s) run on ${target}`;
  return [`ci-wiring: ${gaps.length} of ${declaration.gates.length} gate(s) do not run on ${target}:`, ...gapLines(gaps)].join("\n");
}

export function requiredCommands(scripts: readonly string[]): readonly string[] {
  return [
    ...SCRIPTED.filter((name) => scripts.includes(name)).flatMap((name) =>
      name === "build" ? [`bun run ${name}`, BUILT_TREE] : [`bun run ${name}`],
    ),
    TITLE_LINT,
  ];
}

export function declarationFor(scripts: readonly string[], branch: string): Declaration {
  const tiers = SPLIT_TIERS.every((tier) => scripts.includes(testScript(tier))) ? SPLIT_TIERS : [];
  return {
    gates: requiredCommands(scripts).map((command) => ({
      command,
      words: command.split(" "),
      alternatives: command === TITLE_LINT ? TITLE_CALLS.map((call) => call.split(" ")) : [],
      partition: command === WHOLE_SUITE ? tiers : [],
    })),
    defaultBranch: branch,
    lintGates: KIT_GATES,
  };
}

export const parseWorkflow = (path: string, text: string): Effect.Effect<Workflow, WiringError> =>
  Effect.try({
    try: () => ({ path, document: Bun.YAML.parse(text), text }),
    catch: (error) => new WiringError({ message: `cannot parse ${path}: ${String(error)}` }),
  });

const readManifest = Effect.fn("readManifest")(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const file = (yield* Path.Path).join(root, "package.json");
  return (yield* fs.exists(file))
    ? yield* fs.readFileString(file).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(ScriptsManifest))),
        Effect.mapError((cause) => new WiringError({ message: `cannot read ${file}: ${cause.message}` })),
      )
    : ScriptsManifest.make({});
});

const readScripts = Effect.fn("readScripts")(function* (root: string) {
  return new Map(Object.entries((yield* readManifest(root)).scripts ?? {}));
});

export const readDeclaration = Effect.fn("readDeclaration")(function* (root: string) {
  return declarationFor([...(yield* readScripts(root)).keys()], yield* defaultBranch(root));
});

// Only GitHub's event says whether the repository is private, so a run outside CI judges what holds in either.
const readVisibility = Effect.gen(function* () {
  const eventPath = yield* Config.String("GITHUB_EVENT_PATH").pipe(Config.withDefault(""));
  if (eventPath === "") return "unknown" satisfies Visibility;
  return yield* (yield* FileSystem.FileSystem).readFileString(eventPath).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(EventRepository)),
    Effect.map(({ repository }): Visibility => (repository.private ? "private" : "public")),
    Effect.catchTag(["PlatformError", "SchemaError"], () => Effect.succeed<Visibility>("unknown")),
  );
});

export const readWorkflows = Effect.fn("readWorkflows")(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = path.join(root, WORKFLOWS);
  if (!(yield* fs.exists(directory))) return [];
  const files = (yield* fs.readDirectory(directory))
    .filter((name) => name.endsWith(".yml") || name.endsWith(".yaml"))
    .sort();
  return yield* Effect.forEach(files, (name) =>
    fs
      .readFileString(path.join(directory, name))
      .pipe(Effect.flatMap((text) => parseWorkflow(`${WORKFLOWS}/${name}`, text))),
  );
});

const mutationFits = Effect.fn("mutationFits")(function* (workflows: readonly Workflow[], expected: string) {
  const held = workflows.find(({ path }) => path === MUTATION_PATH);
  if (held === undefined || isWrittenMutation(held, expected)) return true;
  yield* Console.error(`ci-wiring: ${MUTATION_PATH} differs from the file checks-setup writes: delete it and run checks-setup to write it again`);
  return false;
});

const checkMutation = Effect.fn("checkMutation")(function* (root: string, workflows: readonly Workflow[], calls: MutationCalls) {
  const { values, locations } = yield* loadSettings(root);
  const count = yield* decodeMutationShardCount(values["mutationShardCount"], settingLocation(locations, "mutationShardCount"));
  const expected = mutationWorkflow(count);
  const handRolled = findHandRolledMutation(workflows, calls, expected);
  if (handRolled.length > 0) yield* Console.error(formatHandRolledReport(handRolled));
  const fits = yield* mutationFits(workflows, expected);
  return { expected, ok: fits && handRolled.length === 0 };
});

type WrittenSet = { readonly set: CallerSet; readonly kept: KeptFiles };

const writtenSetOf = Effect.fn("writtenSetOf")(function* (root: string, workflows: readonly Workflow[]) {
  if (workflows.length === 0) return undefined;
  return yield* Effect.gen(function* () {
    const inputs = yield* callerInputsOf(root);
    const set = yield* callerSetOf(workflows, {}, "checks-workflows --write", inputs.publishes, inputs.publishWorkspaces, inputs.needsReleaseChecks, inputs.publicRepository, inputs.docsBuild, inputs.hasE2e, inputs.releaseAssets, inputs.platformPackages, inputs.testTierShards, inputs.extraTestJobs, inputs.flakeCron, inputs.mutationShardCount, inputs);
    return { set, kept: { kit: inputs.kit, handWrittenFiles: inputs.handWrittenFiles } };
  }).pipe(Effect.catch((fault) => Console.error(`ci-wiring: ${fault.message}`).pipe(Effect.as(undefined))));
});

const holdsWrittenSet = Effect.fn("holdsWrittenSet")(function* (root: string, workflows: readonly Workflow[], { set, kept }: WrittenSet) {
  const present = workflows.map(({ path, text }) => ({ name: path.slice(WORKFLOWS.length + 1), text }));
  const actions = yield* readActionFiles(root).pipe(Effect.catch((fault) => Console.error(`ci-wiring: ${fault.message}`).pipe(Effect.as(undefined))));
  return actions !== undefined && countOf(heldDifferences(set, present, actions, kept)) === 0;
});

const reportGaps = Effect.fn("reportGaps")(function* (root: string, workflows: readonly Workflow[], written: WrittenSet | undefined) {
  if (written !== undefined && (yield* holdsWrittenSet(root, workflows, written))) {
    yield* Console.log(`ci-wiring: ${WORKFLOWS} holds the set checks-workflows writes, so the set runs every gate`);
    return [];
  }
  const declaration = yield* readDeclaration(root);
  const gaps = findGaps(declaration, workflows);
  const gapReport = formatReport(declaration, gaps);
  yield* gaps.length > 0 ? Console.error(gapReport) : Console.log(gapReport);
  return gaps;
});

const changelogPresent = Effect.fn("changelogPresent")(function* (root: string, usesRelease: boolean) {
  if (!usesRelease) return true;
  if (yield* committedChangelog(root, "HEAD")) return true;
  yield* Console.error(`ci-wiring: ${CHANGELOG} is missing from HEAD at the repository root; add and commit ${CHANGELOG} before releasing`);
  return false;
});

const wiring = Effect.gen(function* () {
  const root = (yield* git(["rev-parse", "--show-toplevel"])).trim();
  const workflows = yield* readWorkflows(root);
  const manifest = yield* readManifest(root);
  const written = yield* writtenSetOf(root, workflows);
  const gaps = yield* reportGaps(root, workflows, written);
  const missing = findMissingWorkflows(workflows);
  if (missing.length > 0) yield* Console.error(formatMissingReport(missing));
  const scripts = new Map(Object.entries(manifest.scripts ?? {}));
  const visibility = yield* readVisibility;
  const runs = workflows.flatMap((workflow) => workflowJobs(workflow).flatMap(([, job]) => jobRuns(workflow, job)));
  const runners = yield* readRunnerConfig(root);
  const shellFiles = yield* readShellFiles(root, scripts, runs);
  const mutation = yield* checkMutation(root, workflows, { scripts, files: shellFiles });
  // The written mutation workflow runs on the hosted runner in every repository.
  const faults = findRunnerFaults({ visibility, scripts, files: shellFiles, runners }, workflows.filter((workflow) => !isWrittenMutation(workflow, mutation.expected)));
  if (faults.length > 0) yield* Console.error(formatRunnerReport(faults));
  const bunFaults = findBunPinFaults(yield* readBunPinPolicy(root, workflows), workflows);
  if (bunFaults.length > 0) yield* Console.error(formatBunPinReport(bunFaults));
  const scheduleFiles = yield* readScheduleFiles(root, scripts, runs);
  const changelog = yield* changelogPresent(root, runs.some((run) => runsBin(run, scripts, (file) => scheduleFiles.get(file), ([program = ""]) => isBinIn(RELEASE_PREPARATION_BINS, program), true)));
  const owner = { visibility, publishes: manifest.private !== true };
  const scheduled = findScheduledReleases(workflows, { scripts, files: scheduleFiles }, owner);
  if (scheduled.length > 0) yield* Console.error(formatScheduleReport(scheduled));
  const flake = written === undefined ? undefined : scheduledFlakeOf(written.set);
  const scheduledFlake = flake === undefined ? undefined : { path: `${WORKFLOWS}/${flake.name}`, text: flake.text };
  const scheduledRuns = findScheduledRuns(workflows, { scripts, files: scheduleFiles }, owner, scheduledFlake);
  if (scheduledRuns.length > 0) yield* Console.error(formatScheduledRunReport(scheduledRuns));
  const longJobs = findLongJobs(workflows);
  if (longJobs.length > 0) yield* Console.error(formatLongJobReport(longJobs));
  return mutation.ok && changelog && [gaps, faults, missing, bunFaults, scheduled, scheduledRuns, longJobs].every((found) => found.length === 0);
});

if (import.meta.main) runMain("ci-wiring", wiring);
