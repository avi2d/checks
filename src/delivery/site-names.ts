import { Effect, FileSystem, Path, Schema } from "effect";
import { FlakeCron } from "../core/cron-fields.ts";
import { HandWrittenFiles } from "../core/hand-written-files.ts";
import { KIT_PACKAGE_NAME } from "../core/test-script.ts";
import { decodeMutationShardCount, decodeSetting, ExtraTestJobs, loadSettings, PlatformPackages, ReleaseAssets, RepositoryVisibility, SetupNix, TestTierShards, SETTINGS_FILE, settingLocation, type SettingLocations, type ExtraTestJob } from "../core/settings.ts";
import { callerOptionsOf, RELEASE_ASSETS_SCRIPT, type CallerOptions } from "./caller-options.ts";
import { retryJobOf } from "./retry-jobs.ts";
import { ciJobsOf, extraTestJobFault, extraTestNeedsFault, retryNameClash, testTierOf, type CiJobs } from "./ci-jobs.ts";
import { WorkspacePatterns, publicWorkspacesOf } from "./workspace-packages.ts";
import { readTestScriptContext } from "./test-scripts.ts";
import { calledFileOf, isRecord, workflowJobs, type Workflow } from "./workflow-references.ts";

export const WORKFLOWS = ".github/workflows";

export const SITE_NAME_KEYS = ["pages", "domain", "production"] as const;

type SiteNameKey = (typeof SITE_NAME_KEYS)[number];

export const SITE_NAME_VARIABLES = { pages: "SITE_PAGES", domain: "SITE_DOMAIN", production: "SITE_PRODUCTION" } as const satisfies Readonly<Record<SiteNameKey, string>>;

const PLACEHOLDERS = { pages: "<project>", domain: "<domain>", production: "<owner/name>" } as const satisfies Readonly<Record<SiteNameKey, string>>;

const ProjectName = Schema.String.check(
  Schema.isPattern(/^[a-z0-9](?:[a-z0-9-]{0,47}[a-z0-9])?$/, { message: "is not a Cloudflare Pages project name, such as acme" }),
);
const Domain = Schema.String.check(Schema.isPattern(/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/, { message: "is not a domain, such as acme.example" }));
const Repository = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/, { message: "is not a repository, such as acme/acme.example" }));

const SiteNames = Schema.Struct({ pages: ProjectName, domain: Domain, production: Repository });

export type SiteNames = typeof SiteNames.Type;

const decodeSiteNames = Schema.decodeUnknownEffect(SiteNames);

export type SiteNameFlags = Readonly<Partial<Record<SiteNameKey, string>>>;

export type CallerSet = (
  | { readonly kind: "code"; readonly ci: CiJobs; readonly options: CallerOptions }
  | { readonly kind: "site"; readonly names: SiteNames; readonly ci: CiJobs; readonly options: CallerOptions }
) & { readonly testTierShards?: TestTierShards; readonly extraTestJobs?: readonly ExtraTestJob[]; readonly mutationShardCount?: number };

class CallerSetFault extends Schema.TaggedError<CallerSetFault>()("CallerSetFault", {
  message: Schema.String,
}) {}

type HeldName = { readonly key: SiteNameKey; readonly value: string; readonly path: string };

const SITE_CALLERS = ["site-ci.yml", "site-main.yml", "site-production.yml", "site-preview.yml", "preview-remove.yml"] as const;

function calledSiteCaller(uses: unknown): string | undefined {
  const file = calledFileOf(uses);
  return file !== undefined && (SITE_CALLERS as readonly string[]).includes(file) ? file : undefined;
}

function writtenNames(workflow: Workflow): readonly HeldName[] {
  const env = isRecord(workflow.document) ? workflow.document["env"] : undefined;
  if (!isRecord(env)) return [];
  return SITE_NAME_KEYS.flatMap((key): readonly HeldName[] => {
    const value = env[SITE_NAME_VARIABLES[key]];
    return typeof value === "string" ? [{ key, value, path: workflow.path }] : [];
  });
}

function calledNames(workflow: Workflow): readonly HeldName[] {
  return workflowJobs(workflow)
    .filter(([, job]) => calledSiteCaller(job["uses"]) !== undefined)
    .flatMap(([, job]) => {
      const inputs = job["with"];
      if (!isRecord(inputs)) return [];
      return SITE_NAME_KEYS.flatMap((key): readonly HeldName[] => {
        const value = inputs[key];
        return typeof value === "string" ? [{ key, value, path: workflow.path }] : [];
      });
    });
}

function heldNames(workflow: Workflow): readonly HeldName[] {
  return [...writtenNames(workflow), ...calledNames(workflow)];
}

function holdsSiteWorkflow(workflows: readonly Workflow[]): boolean {
  return workflows.some((workflow) => writtenNames(workflow).length > 0 || workflowJobs(workflow).some(([, job]) => calledSiteCaller(job["uses"]) !== undefined));
}

function conflictOf(held: readonly HeldName[]): string | undefined {
  for (const key of SITE_NAME_KEYS) {
    const named = held.filter((name) => name.key === key);
    const [first] = named;
    const other = named.find((name) => name.value !== first?.value);
    if (first !== undefined && other !== undefined) {
      return `${first.path} passes ${key} ${first.value} and ${other.path} passes ${key} ${other.value}, so make the site workflows agree`;
    }
  }
  return undefined;
}

export function flagMismatchOf(workflows: readonly Workflow[], flags: SiteNameFlags): string | undefined {
  const held = workflows.flatMap(heldNames);
  for (const key of SITE_NAME_KEYS) {
    const flag = flags[key];
    if (flag === undefined) continue;
    const other = held.find((name) => name.key === key && name.value !== flag);
    if (other !== undefined) return `${other.path} passes ${key} ${other.value} and --${key} passes ${flag}, so rename with checks-workflows --write`;
  }
  return undefined;
}

function listed(keys: readonly SiteNameKey[]): string {
  return keys.length > 1 ? `${keys.slice(0, -1).join(", ")} and ${keys.at(-1) ?? ""}` : keys.join("");
}

function flagsOf(keys: readonly SiteNameKey[]): string {
  return keys.map((key) => `--${key} ${PLACEHOLDERS[key]}`).join(" ");
}

const heldWorkflow = (workflows: readonly Workflow[]) => (name: string) => workflows.find(({ path }) => path === `${WORKFLOWS}/${name}`);

type UncarriedInput = { readonly path: string; readonly name: string; readonly file: string; readonly input: string };

function uncarriedInputs(workflows: readonly Workflow[]): readonly UncarriedInput[] {
  return workflows.flatMap((workflow) =>
    workflowJobs(workflow).flatMap(([name, job]) => {
      const file = calledSiteCaller(job["uses"]);
      if (file === undefined) return [];
      const inputs = job["with"];
      if (!isRecord(inputs)) return [];
      return Object.keys(inputs)
        .filter((input) => !SITE_NAME_KEYS.some((key) => key === input))
        .map((input) => ({ path: workflow.path, name, file, input }));
    })
  );
}

const heldCiJobs = (kind: CallerSet["kind"], workflows: readonly Workflow[], publicRepository: boolean, docsBuild: boolean, hasE2e: boolean | undefined, declared: readonly string[]) =>
  ciJobsOf(kind, heldWorkflow(workflows)("ci.yml"), { publicRepository, docsBuild, hasE2e, declared }).pipe(Effect.mapError((fault) => new CallerSetFault({ message: fault.message })));

function releaseAssetsFault(site: boolean, publicRepository: boolean, locations: SettingLocations): string | undefined {
  if (site) return `${SETTINGS_FILE} sets ${settingLocation(locations, "releaseAssets")}, but a site's main.yml holds no release job to attach the assets to, so remove it`;
  if (!publicRepository) return `${SETTINGS_FILE} sets ${settingLocation(locations, "releaseAssets")} in a private repository, where checks-ci-wiring refuses the macOS runner the assets job needs, so remove it`;
  return undefined;
}

function platformPackagesFault(site: boolean, publicRepository: boolean, publishes: boolean, publishWorkspaces: boolean, locations: SettingLocations): string | undefined {
  if (site) return `${SETTINGS_FILE} sets ${settingLocation(locations, "platformPackages")}, but a site's main.yml holds no release job to publish the packages from, so remove it`;
  if (!publicRepository) return `${SETTINGS_FILE} sets ${settingLocation(locations, "platformPackages")} in a private repository, where checks-ci-wiring refuses the hosted runners the binaries job needs, so remove it`;
  if (!publishes && !publishWorkspaces) return `${SETTINGS_FILE} sets ${settingLocation(locations, "platformPackages")}, but package.json is private, so no published package names the platform packages; remove it or publish package.json`;
  return undefined;
}

function workflowOptionFault(site: boolean, options: Pick<CallerOptions, "setupNix" | "flakeCron" | "releaseAssets" | "platformPackages" | "publicRepository" | "publishes" | "publishWorkspaces">, locations: SettingLocations): string | undefined {
  if (site && options.flakeCron !== undefined) return `${SETTINGS_FILE} sets ${settingLocation(locations, "flakeCron")}, but a site does not have a flake.yml, so remove it`;
  if (site && options.setupNix) return `${SETTINGS_FILE} sets ${settingLocation(locations, "setupNix")}, but a site does not support Nix setup, so remove it`;
  if (options.setupNix && options.publicRepository) return `${SETTINGS_FILE} sets ${settingLocation(locations, "setupNix")} in a public repository, where ci.yml and whole-tree-run.yml run tests on GitHub-hosted runners without Nix, so remove it`;
  const assetsFault = options.releaseAssets ? releaseAssetsFault(site, options.publicRepository, locations) : undefined;
  return assetsFault ?? (options.platformPackages === undefined ? undefined : platformPackagesFault(site, options.publicRepository, options.publishes, options.publishWorkspaces, locations));
}

function testTierShardsFault(ci: CiJobs, testTierShards: TestTierShards | undefined, locations: SettingLocations): string | undefined {
  const tier = (["unit", "e2e"] as const).find((candidate) => testTierShards?.[candidate] !== undefined && !ci.tests.some((test) => testTierOf(test.run) === candidate));
  return tier === undefined ? undefined : `${SETTINGS_FILE} sets ${settingLocation(locations, "testTierShards")}.${tier}, but ci.yml has no default ${tier} test job running bunx checks-test --pr --tier=${tier}, so use that command or remove the key`;
}

const needsFaultOf = (extraTestJobs: readonly ExtraTestJob[] | undefined, ci: CiJobs, buildDocs: boolean, locations: SettingLocations): string | undefined => {
  const supported = ["changes", "static", ...(buildDocs ? ["docs"] : []), ...ci.tests.filter(({ readsBuild }) => !readsBuild).map(({ name }) => name), ...(extraTestJobs ?? []).map(({ name }) => name)];
  return (extraTestJobs ?? []).map((job) => extraTestNeedsFault(job, extraTestJobs ?? [], supported, settingLocation(locations, "extraTestJobs"))).find((fault) => fault !== undefined);
};

function retryNameFaultOf(ci: CiJobs, extraTestJobs: readonly ExtraTestJob[] | undefined, locations: SettingLocations): string | undefined {
  const extraNames = (extraTestJobs ?? []).map(({ name }) => name);
  const repeated = retryNameClash([...ci.tests.map(({ name }) => name), ...extraNames]);
  if (repeated === undefined) return undefined;
  const taken = retryJobOf(repeated);
  const at = extraNames.includes(taken) ? `${SETTINGS_FILE} ${settingLocation(locations, "extraTestJobs")} job ${taken}` : `${WORKFLOWS}/ci.yml holds test job ${taken}, which`;
  return `${at} takes the name of the job that runs ${repeated} again after GitHub cancels it before a runner takes it, so rename it`;
}

export const callerSetOf = Effect.fn("callerSetOf")(function* (workflows: readonly Workflow[], flags: SiteNameFlags, rerun: string, publishes: boolean, publishWorkspaces: boolean, needsReleaseChecks: boolean, publicRepository: boolean, docsBuild?: boolean, hasE2e?: boolean, releaseAssets?: boolean, platformPackages?: PlatformPackages, testTierShards?: TestTierShards, extraTestJobs?: readonly ExtraTestJob[], flakeCron?: string, mutationShardCount?: number, { setupNix = false, settingLocations: locations = {} }: Partial<Pick<CallerInputs, "setupNix" | "settingLocations">> = {}) {
  const buildDocs = docsBuild === true;
  const attachAssets = releaseAssets === true;
  const flagged = SITE_NAME_KEYS.some((key) => flags[key] !== undefined);
  const options = callerOptionsOf(heldWorkflow(workflows), publishes, publishWorkspaces, needsReleaseChecks, publicRepository, buildDocs, attachAssets, platformPackages, flakeCron, setupNix);
  const [extra] = uncarriedInputs(workflows);
  if (extra !== undefined) {
    return yield* new CallerSetFault({
      message: `${extra.path} job ${extra.name} passes ${extra.input} to ${extra.file}, an input the written set cannot carry, so remove it by hand`,
    });
  }
  const site = holdsSiteWorkflow(workflows) || flagged;
  const optionFault = workflowOptionFault(site, options, locations);
  if (optionFault !== undefined) return yield* new CallerSetFault({ message: optionFault });
  const extraFault = (extraTestJobs ?? []).map((job) => extraTestJobFault(job, settingLocation(locations, "extraTestJobs"))).find((fault) => fault !== undefined);
  if (extraFault !== undefined) return yield* new CallerSetFault({ message: extraFault });
  const ci = yield* heldCiJobs(site ? "site" : "code", workflows, publicRepository, buildDocs, hasE2e, (extraTestJobs ?? []).map(({ name }) => name));
  const needsFault = needsFaultOf(extraTestJobs, ci, buildDocs, locations);
  if (needsFault !== undefined) return yield* new CallerSetFault({ message: needsFault });
  const retryFault = retryNameFaultOf(ci, extraTestJobs, locations);
  if (retryFault !== undefined) return yield* new CallerSetFault({ message: retryFault });
  const shardsFault = testTierShardsFault(ci, testTierShards, locations);
  if (shardsFault !== undefined) return yield* new CallerSetFault({ message: shardsFault });
  const settled = { ...(mutationShardCount === undefined ? {} : { mutationShardCount }), ...(testTierShards === undefined ? {} : { testTierShards }), ...(extraTestJobs === undefined || extraTestJobs.length === 0 ? {} : { extraTestJobs }) };
  if (!site) return { kind: "code", ci, options, ...settled } satisfies CallerSet;
  const held = workflows.flatMap(heldNames).filter(({ key }) => flags[key] === undefined);
  const conflict = conflictOf(held);
  if (conflict !== undefined) return yield* new CallerSetFault({ message: conflict });
  const named: Partial<Record<SiteNameKey, string>> = { ...Object.fromEntries(held.map(({ key, value }) => [key, value])), ...flags };
  const missing = SITE_NAME_KEYS.filter((key) => named[key] === undefined);
  if (missing.length > 0) {
    return yield* new CallerSetFault({ message: `the site workflows name no ${listed(missing)}, so run ${rerun} ${flagsOf(missing)}` });
  }
  const names = yield* decodeSiteNames(named).pipe(Effect.mapError((issue) => new CallerSetFault({ message: `a site name ${issue.message}` })));
  return { kind: "site", names, ci, options, ...settled } satisfies CallerSet;
});

const FLAGS = new Map(SITE_NAME_KEYS.map((key) => [`--${key}`, key]));

export type ParsedFlags = { readonly flags: SiteNameFlags; readonly rest: readonly string[] };

export function parseSiteNameFlags(args: readonly string[]): ParsedFlags | undefined {
  const flags: Partial<Record<SiteNameKey, string>> = {};
  const rest: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    const key = FLAGS.get(arg);
    if (key === undefined) {
      rest.push(arg);
      continue;
    }
    const value = args[index + 1];
    if (value === undefined || value.startsWith("--") || flags[key] !== undefined) return undefined;
    flags[key] = value;
    index += 1;
  }
  return { flags, rest };
}

export type HeldFile = { readonly name: string; readonly text: string; readonly workflow: Workflow };

// A file that does not parse names no site, and the comparison still names it.
const parsedOrNothing = (text: string): Effect.Effect<unknown> => Effect.try(() => Bun.YAML.parse(text)).pipe(Effect.catchTag("UnknownError", () => Effect.void));

const decodePackage = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Struct({
  name: Schema.optionalKey(Schema.String),
  private: Schema.optionalKey(Schema.Boolean),
  scripts: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  workspaces: Schema.optionalKey(WorkspacePatterns),
})));

const readPackage = Effect.fn("readPackage")(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const file = (yield* Path.Path).join(root, "package.json");
  if (!(yield* fs.exists(file))) return undefined;
  return yield* fs.readFileString(file).pipe(
    Effect.flatMap(decodePackage),
    Effect.mapError((cause) => new CallerSetFault({ message: `cannot read package.json: ${cause.message}` })),
  );
});

export type CallerInputs = { readonly publishes: boolean; readonly publishWorkspaces: boolean; readonly needsReleaseChecks: boolean; readonly kit: boolean; readonly publicRepository: boolean; readonly docsBuild: boolean; readonly hasE2e: boolean; readonly releaseAssets: boolean; readonly platformPackages: PlatformPackages | undefined; readonly testTierShards?: TestTierShards; readonly extraTestJobs?: readonly ExtraTestJob[]; readonly flakeCron: string | undefined; readonly mutationShardCount: number | undefined; readonly setupNix: boolean; readonly handWrittenFiles: readonly string[]; readonly settingLocations?: SettingLocations };

export type CallerInputOverrides = { readonly private?: boolean; readonly hasTestScript?: boolean };

export const callerInputsOf = Effect.fn("callerInputsOf")(function* (root: string, overrides?: CallerInputOverrides) {
  const held = yield* readPackage(root);
  const { values: settings, locations } = yield* loadSettings(root);
  const configuredVisibility = settings["repositoryVisibility"];
  const visibility = configuredVisibility === undefined ? "public" : yield* decodeSetting("repositoryVisibility", RepositoryVisibility, configuredVisibility, settingLocation(locations, "repositoryVisibility"));
  const configuredAssets = settings["releaseAssets"];
  const releaseAssets = configuredAssets === undefined ? false : yield* decodeSetting("releaseAssets", ReleaseAssets, configuredAssets, settingLocation(locations, "releaseAssets"));
  if (releaseAssets && held?.scripts?.[RELEASE_ASSETS_SCRIPT] === undefined) {
    return yield* new CallerSetFault({ message: `${SETTINGS_FILE} sets ${settingLocation(locations, "releaseAssets")}, but package.json defines no ${RELEASE_ASSETS_SCRIPT} script to build the assets, so add the script or remove the setting` });
  }
  const configuredPackages = settings["platformPackages"];
  const platformPackages = configuredPackages === undefined ? undefined : yield* decodeSetting("platformPackages", PlatformPackages, configuredPackages, settingLocation(locations, "platformPackages"));
  if (platformPackages !== undefined && held?.scripts?.[RELEASE_ASSETS_SCRIPT] === undefined) {
    return yield* new CallerSetFault({ message: `${SETTINGS_FILE} sets ${settingLocation(locations, "platformPackages")}, but package.json defines no ${RELEASE_ASSETS_SCRIPT} script to build the binaries, so add the script or remove the setting` });
  }
  if (platformPackages !== undefined && held?.name === KIT_PACKAGE_NAME) {
    return yield* new CallerSetFault({ message: `${SETTINGS_FILE} sets ${settingLocation(locations, "platformPackages")}, but the kit's own release.yml publishes its platform packages, so remove it` });
  }
  const isPrivate = overrides?.private ?? held?.private === true;
  const needsReleaseChecks = overrides?.hasTestScript ?? held?.scripts?.["test"] !== undefined;
  const workspaces = yield* publicWorkspacesOf(root, { private: isPrivate, workspaces: held?.workspaces });
  if (platformPackages !== undefined && isPrivate && workspaces.length > 1) {
    return yield* new CallerSetFault({ message: `${SETTINGS_FILE} sets ${settingLocation(locations, "platformPackages")}, but the private root has more than one public workspace, so publish only one workspace` });
  }
  const configuredShards = settings["testTierShards"];
  const testTierShards = configuredShards === undefined ? undefined : yield* decodeSetting("testTierShards", TestTierShards, configuredShards, settingLocation(locations, "testTierShards"));
  const flakeCron = yield* decodeSetting("flakeCron", Schema.UndefinedOr(FlakeCron), settings["flakeCron"], settingLocation(locations, "flakeCron"));
  const mutationShardCount = yield* decodeMutationShardCount(settings["mutationShardCount"], settingLocation(locations, "mutationShardCount"));
  const configuredExtra = settings["extraTestJobs"];
  const extraTestJobs = configuredExtra === undefined ? undefined : yield* decodeSetting("extraTestJobs", ExtraTestJobs, configuredExtra, settingLocation(locations, "extraTestJobs"));
  const setupNix = (yield* decodeSetting("setupNix", Schema.UndefinedOr(SetupNix), settings["setupNix"])) ?? false;
  const handWrittenFiles = (yield* decodeSetting("handWrittenFiles", Schema.UndefinedOr(HandWrittenFiles), settings["handWrittenFiles"], settingLocation(locations, "handWrittenFiles"))) ?? [];
  const hasE2e = (yield* readTestScriptContext(root, held?.name)).present.has("e2e");
  return { setupNix, handWrittenFiles, settingLocations: locations, publishes: !isPrivate, publishWorkspaces: workspaces.length > 0, needsReleaseChecks, kit: held?.name === KIT_PACKAGE_NAME, publicRepository: visibility === "public", docsBuild: held?.scripts?.["docs:build"] !== undefined, hasE2e, releaseAssets, platformPackages, flakeCron, mutationShardCount, ...(testTierShards === undefined ? {} : { testTierShards }), ...(extraTestJobs === undefined ? {} : { extraTestJobs }) } satisfies CallerInputs;
});

export const readWorkflowFiles = Effect.fn("readWorkflowFiles")(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const directory = (yield* Path.Path).join(root, WORKFLOWS);
  if (!(yield* fs.exists(directory))) return [];
  const names = (yield* fs.readDirectory(directory)).filter((name) => name.endsWith(".yml") || name.endsWith(".yaml")).sort();
  return yield* Effect.forEach(names, (name) =>
    Effect.gen(function* () {
      const text = yield* fs.readFileString(`${directory}/${name}`);
      return { name, text, workflow: { path: `${WORKFLOWS}/${name}`, document: yield* parsedOrNothing(text), text } } satisfies HeldFile;
    }),
  );
});

