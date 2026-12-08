import { Console, Effect, FileSystem, Path, Schema, Struct } from "effect";
import { browserSettingDestination, LegacyBrowserFields } from "./browser-settings.ts";
import { FlakeCron } from "./cron-fields.ts";
import { HandWrittenFiles } from "./hand-written-files.ts";
import { Usage } from "./main.ts";

export const SETTINGS_FILE = "checks.config.ts";

const MANIFEST = "package.json";

export const DEFAULT_AGENT_TESTS = { allowLocal: false } as const;

const AllowAgentRunsOutsideCI = Schema.Boolean.annotate({
  description: "Whether agents may start tests outside CI. This setting does not restrict people or CI.",
  default: DEFAULT_AGENT_TESTS.allowLocal,
});

export const AgentTests = Schema.Struct({ allowLocal: Schema.optionalKey(AllowAgentRunsOutsideCI) }).annotate({
  description: "The settings for test runs started by agents.",
  default: DEFAULT_AGENT_TESTS,
});

export const DEFAULT_TEST_FILE_MAX_SECONDS = 120;

export const TestFileMaxSeconds = Schema.Finite.check(
  Schema.isGreaterThan(0),
  Schema.isLessThanOrEqualTo(DEFAULT_TEST_FILE_MAX_SECONDS),
);

export const TestFileSkips = Schema.Array(Schema.NonEmptyString);

export const TestFileTimings = Schema.Record(Schema.NonEmptyString, Schema.Finite.check(Schema.isGreaterThan(0)));

const ShardCount = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(256));
export const TestTierShards = Schema.Struct({ unit: Schema.optionalKey(ShardCount), e2e: Schema.optionalKey(ShardCount) });
export type TestTierShards = typeof TestTierShards.Type;

export const TrackerKeyPrefixes = Schema.Array(Schema.String.check(Schema.isPattern(/^[A-Z][A-Z0-9]*$/u)));

export const Smoke = Schema.Array(Schema.NonEmptyString);

export const Reach = Schema.Record(Schema.String, Schema.Array(Schema.String));

export const MutationRunner = Schema.NonEmptyArray(Schema.NonEmptyString);

export const DEFAULT_MUTATION_SHARD_COUNT = 12;

const MutationShardCount = ShardCount.annotate({
  description: "The maximum number of shards in the generated mutation refresh, as an integer from 1 to 256.",
  default: DEFAULT_MUTATION_SHARD_COUNT,
});

export const SelfHostedRunners = Schema.Array(Schema.NonEmptyArray(Schema.NonEmptyString));

export const Inputs = Schema.Struct({ inputs: Schema.NonEmptyArray(Schema.NonEmptyString) });

export const NestedOxlintConfigs = Schema.Record(Schema.NonEmptyString, Schema.NonEmptyArray(Schema.NonEmptyString));

export const RepositoryVisibility = Schema.Literals(["public", "private"]);

export const ReleaseAssets = Schema.Boolean;

const PLATFORM_NAMES = ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64"] as const;

export type PlatformName = (typeof PLATFORM_NAMES)[number];

const PLATFORM_DESCRIPTIONS = { description: "The platforms to build on and publish a package for." };

export const PlatformPackages = Schema.Struct({
  binary: Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9._-]*$/u, { message: "is not a lowercase file name, such as acme" })).annotate({
    description: "The name release:assets gives each compiled file, which it writes as <binary>-<os>-<cpu>.",
  }),
  platforms: Schema.NonEmptyArray(Schema.Literals(PLATFORM_NAMES))
    .annotate(PLATFORM_DESCRIPTIONS)
    .check(Schema.makeFilter((platforms) => new Set(platforms).size === platforms.length || "names a platform twice", PLATFORM_DESCRIPTIONS)),
});

export type PlatformPackages = typeof PlatformPackages.Type;

const Command = Schema.String.check(Schema.isPattern(/^[^\r\n]*\S[^\r\n]*$/u, { message: "is not one line holding a command" }));

const JobId = Schema.String.check(Schema.isPattern(/^[A-Za-z_][A-Za-z0-9_-]*$/u, { message: "is not a job id, such as sandbox" }));
const EnvName = Schema.String.check(Schema.isPattern(/^[A-Za-z_][A-Za-z0-9_]*$/u, { message: "is not an environment variable name, such as SANDBOX_TESTS" }));
const EnvValue = Schema.String.check(Schema.isPattern(/^[^\r\n]*$/u, { message: "is not one line" }));

export const ExtraTestJob = Schema.Struct({
  name: JobId.annotate({
    description: "The id of the job in ci.yml, which the checks job requires.",
  }),
  env: Schema.optionalKey(
    Schema.Record(EnvName, EnvValue).annotate({ description: "The environment variables the job sets for its setup and test commands." }),
  ),
  needs: Schema.optionalKey(Schema.Array(JobId).annotate({ description: "The generated jobs the job waits for besides changes, excluding site and test jobs that read its build." })),
  runAfterFailure: Schema.optionalKey(Schema.Boolean.annotate({ description: "Whether the job runs after failed or skipped dependencies unless cancelled, while keeping its release and docs-only filters.", default: false })),
  testEnv: Schema.optionalKey(Schema.Record(EnvName, EnvValue).annotate({ description: "The environment variables set only on the step whose id is test, which the setup commands do not read." })),
  setup: Schema.optionalKey(Schema.Array(Command).annotate({ description: "The commands the job runs, one step each, before the test command, such as one that installs a tool." })),
  run: Command.annotate({ description: "The test command." }),
});

export type ExtraTestJob = typeof ExtraTestJob.Type;

const EXTRA_TEST_JOBS_ANNOTATIONS = {
  description: "The test jobs the generated ci.yml runs beside its default ones, each with its own environment, setup commands, test command, waited-for jobs and test step environment.",
  default: [],
};

export const ExtraTestJobs = Schema.Array(ExtraTestJob).annotate(EXTRA_TEST_JOBS_ANNOTATIONS).check(
  Schema.makeFilter((jobs) => new Set(jobs.map(({ name }) => name)).size === jobs.length || "names a job twice", EXTRA_TEST_JOBS_ANNOTATIONS),
);

const LegacySettings = Schema.Struct({
  repositoryVisibility: Schema.optionalKey(RepositoryVisibility.annotate({ description: "The GitHub repository visibility that selects generated workflow runners.", default: "public" })),
  releaseAssets: Schema.optionalKey(ReleaseAssets.annotate({
    description: "Whether the generated main.yml, or the kit's release.yml, builds the files bun run release:assets writes on Linux and macOS and attaches them to each GitHub release.",
    default: false,
  })),
  platformPackages: Schema.optionalKey(PlatformPackages.annotate({
    description: "The compiled binary the generated main.yml builds on each named platform and publishes as one npm package per platform before the main package, which lists them as optionalDependencies.",
  })),
  extraTestJobs: Schema.optionalKey(ExtraTestJobs),
  flakeCron: Schema.optionalKey(FlakeCron),
  trackerKeyPrefixes: Schema.optionalKey(TrackerKeyPrefixes.annotate({
    description: "The uppercase tracker prefixes whose numbered keys the comment gate refuses.",
    default: [],
  })),
  smoke: Schema.optionalKey(Smoke.annotate({ description: "The extra test files to run with the local unit tier." })),
  reach: Schema.optionalKey(Reach.annotate({ description: "The tests to run when a changed path is missing from the import graph." })),
  mutationRunner: Schema.optionalKey(MutationRunner.annotate({ description: "The runner labels for mutation jobs in a private repository." })),
  mutationShardCount: Schema.optionalKey(MutationShardCount),
  selfHostedRunners: Schema.optionalKey(SelfHostedRunners.annotate({ description: "The other sets of self-hosted runner labels that jobs in a private repository may use." })),
  ...LegacyBrowserFields,
  copy: Schema.optionalKey(Inputs.annotate({ description: "The input globs for the copy gate." })),
  frontendSyntax: Schema.optionalKey(Inputs.annotate({ description: "The input globs for the frontend syntax gate." })),
  nestedOxlintConfigs: Schema.optionalKey(NestedOxlintConfigs.annotate({
    description: "The rules each nested oxlint config, named by its repository-relative path, may turn off, down to a lower severity, or to other options than the root oxlint config sets.",
  })),
  agentTests: Schema.optionalKey(AgentTests),
  testFileMaxSeconds: Schema.optionalKey(TestFileMaxSeconds.annotate({
    description: "The time limit in seconds for each test file in CI.",
    default: DEFAULT_TEST_FILE_MAX_SECONDS,
  })),
  testTierShards: Schema.optionalKey(TestTierShards.annotate({ description: "The number of parallel CI jobs for each test tier." })),
  testFileTimings: Schema.optionalKey(TestFileTimings.annotate({ description: "The recorded seconds per test file, which balance the shards." })),
  testFileSkips: Schema.optionalKey(TestFileSkips.annotate({
    description: "The repository-relative paths of test files to exclude from checks-test.",
    default: [],
  })),
});

const legacy = LegacySettings.fields;

export const SetupNix = Schema.Boolean.annotate({
  description: "Whether unit, e2e, release suite, flake, and whole-tree test jobs in private code repositories run nix --version before tests. The jobs do not install Nix.",
  default: false,
});

const workflowOnly = { setupNix: Schema.optionalKey(SetupNix), handWrittenFiles: Schema.optionalKey(HandWrittenFiles) };

export type SettingKey = keyof typeof legacy | keyof typeof workflowOnly;

const groupedSources = { ...legacy, agentTests: Schema.optionalKey(AllowAgentRunsOutsideCI) };

function moved<const Key extends keyof typeof legacy>(legacyKey: Key) {
  return { legacyKey, schema: groupedSources[legacyKey] };
}

interface MovedSchema extends Struct.Lambda {
  <Field extends { readonly schema: unknown }>(field: Field): Field["schema"];
  readonly "~lambda.out": this["~lambda.in"] extends { readonly schema: infer Schema } ? Schema : never;
}

const schemaOf = Struct.lambda<MovedSchema>((field) => field.schema);

const MOVES = {
  workflows: {
    repositoryVisibility: moved("repositoryVisibility"),
    releaseAssets: moved("releaseAssets"),
    platformPackages: moved("platformPackages"),
    extraTestJobs: moved("extraTestJobs"),
    mutationRunsOn: moved("mutationRunner"),
    mutationShardCount: moved("mutationShardCount"),
    selfHostedRunsOn: moved("selfHostedRunners"),
    testShards: moved("testTierShards"),
    flakeCron: moved("flakeCron"),
  },
  test: {
    extraLocalFiles: moved("smoke"),
    affected: moved("reach"),
    allowAgentRunsOutsideCI: moved("agentTests"),
    fileTimeoutSeconds: moved("testFileMaxSeconds"),
    fileTimingsSeconds: moved("testFileTimings"),
    excludeFiles: moved("testFileSkips"),
  },
  commentGate: { trackerKeyPrefixes: moved("trackerKeyPrefixes") },
  lintCoverage: { allowedNestedOxlintRules: moved("nestedOxlintConfigs") },
};

function legacyKeys(section: Readonly<Record<string, { readonly legacyKey: SettingKey }>>) {
  return Object.fromEntries(Object.entries(section).map(([key, field]) => [key, field.legacyKey] as const));
}

export const TRANSITION_KEYS = {
  workflows: legacyKeys(MOVES.workflows),
  test: legacyKeys(MOVES.test),
  commentGate: legacyKeys(MOVES.commentGate),
  lintCoverage: legacyKeys(MOVES.lintCoverage),
};

export const GROUPED_KEYS = {
  ...TRANSITION_KEYS,
  workflows: { ...TRANSITION_KEYS.workflows, ...Object.fromEntries(Struct.keys(workflowOnly).map((key) => [key, key] as const)) },
};

export const GroupedSettings = {
  workflows: Schema.Struct({ ...Struct.map(schemaOf)(MOVES.workflows), ...workflowOnly }),
  test: Schema.Struct(Struct.map(schemaOf)(MOVES.test)),
  commentGate: Schema.Struct(Struct.map(schemaOf)(MOVES.commentGate)),
  lintCoverage: Schema.Struct(Struct.map(schemaOf)(MOVES.lintCoverage)),
};

export const Settings = Schema.Struct({
  workflows: Schema.optionalKey(GroupedSettings.workflows),
  test: Schema.optionalKey(GroupedSettings.test),
  copy: legacy.copy,
  frontendSyntax: legacy.frontendSyntax,
  commentGate: Schema.optionalKey(GroupedSettings.commentGate),
  lintCoverage: Schema.optionalKey(GroupedSettings.lintCoverage),
});

const SETTING_KEYS = [...Object.keys(Settings.fields), ...Object.keys(legacy).filter((key) => !Object.hasOwn(Settings.fields, key))];
const reportedDeprecations = new Set<string>();

export type SettingLocations = Readonly<Partial<Record<SettingKey, string>>>;

export type LoadedSettings = {
  readonly values: Readonly<Record<string, unknown>>;
  readonly locations: SettingLocations;
};

export function settingPath(key: SettingKey): string {
  for (const [section, keys] of Object.entries(GROUPED_KEYS)) {
    for (const [member, legacyKey] of Object.entries(keys)) {
      if (key === legacyKey) return `${section}.${member}`;
    }
  }
  return key;
}

export function flatSettingPath(key: SettingKey): string {
  return key === "agentTests" ? "agentTests.allowLocal" : key;
}

export function settingLocation(locations: SettingLocations, key: SettingKey): string {
  return locations[key] ?? settingPath(key);
}

export type OldPlace = { readonly file: string } | { readonly manifestKey: string };

const UnknownFields = Schema.Record(Schema.String, Schema.Unknown);

const SettingsModule = Schema.Struct({ default: UnknownFields });

const decodeSettingsModule = Schema.decodeUnknownEffect(SettingsModule);

const OldManifest = Schema.fromJsonString(Schema.Struct({ checks: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)) }));

const decodeOldManifest = Schema.decodeUnknownEffect(OldManifest);

export const refuseUnknownSettings = Effect.fn("refuseUnknownSettings")(function* (
  location: string, raw: Readonly<Record<string, unknown>>, known: readonly string[], recommended: readonly string[] = known,
) {
  const unknown = Object.keys(raw).filter((key) => !known.includes(key));
  if (unknown.length > 0) {
    return yield* new Usage({ message: `${location} sets ${unknown.join(", ")}, which no command reads; its keys are ${recommended.join(", ")}` });
  }
});

const normalizeSection = Effect.fn("normalizeSection")(function* (
  settings: Record<string, unknown>, locations: Partial<Record<SettingKey, string>>, section: string, keys: Readonly<Record<string, SettingKey>>,
) {
  if (!Object.hasOwn(settings, section)) return;
  const location = `${SETTINGS_FILE} key ${section}`;
  const values = yield* Schema.decodeUnknownEffect(UnknownFields)(settings[section]).pipe(
    Effect.mapError(({ message }) => new Usage({ message: `${location} does not decode: ${message}` })),
  );
  yield* refuseUnknownSettings(location, values, Object.keys(keys));
  delete settings[section];
  for (const [key, legacyKey] of Object.entries(keys)) {
    if (!Object.hasOwn(values, key)) continue;
    const agentPolicy = legacyKey === "agentTests";
    const old = settings[legacyKey];
    const repeated = agentPolicy
      ? old !== undefined && Object.hasOwn(yield* decodeSetting(legacyKey, AgentTests, old, legacyKey), "allowLocal")
      : Object.hasOwn(settings, legacyKey);
    const newPath = `${section}.${key}`;
    if (repeated) {
      return yield* new Usage({ message: `${SETTINGS_FILE} key ${flatSettingPath(legacyKey)} and ${SETTINGS_FILE} key ${newPath} set the same setting; keep only ${newPath}` });
    }
    locations[legacyKey] = newPath;
    settings[legacyKey] = agentPolicy ? { allowLocal: yield* decodeSetting(legacyKey, AllowAgentRunsOutsideCI, values[key], newPath) } : values[key];
  }
});

const DEPRECATED_KEYS = [
  ...Object.values(TRANSITION_KEYS).flatMap((keys) => Object.values(keys)),
  ...Object.keys(LegacyBrowserFields).filter(isOldBrowserKey),
];

function flatKeysPresent(settings: Readonly<Record<string, unknown>>): SettingKey[] {
  return DEPRECATED_KEYS.filter((key) => Object.hasOwn(settings, key));
}

function isOldBrowserKey(key: string): key is keyof typeof LegacyBrowserFields {
  return Object.hasOwn(LegacyBrowserFields, key);
}

function migrationDestination(key: SettingKey): string {
  return isOldBrowserKey(key) ? browserSettingDestination(key) : settingPath(key);
}

const reportDeprecation = Effect.fn("reportDeprecation")(function* (file: string, key: SettingKey) {
  const deprecationId = `${file}\0${key}`;
  if (reportedDeprecations.has(deprecationId)) return;
  reportedDeprecations.add(deprecationId);
  yield* Console.error(`${SETTINGS_FILE} key ${flatSettingPath(key)} is deprecated; move it to ${migrationDestination(key)}`);
});

export const readSettingsModule = Effect.fn("readSettingsModule")(function* (file: string, filename: string, example: string) {
  const fs = yield* FileSystem.FileSystem;
  if (!(yield* fs.exists(file))) return undefined;
  const loaded: unknown = yield* Effect.tryPromise({
    try: () => import(file),
    catch: (cause) => new Usage({ message: `${filename} does not load: ${String(cause)}` }),
  });
  const { default: settings } = yield* decodeSettingsModule(loaded).pipe(
    Effect.mapError(() => new Usage({ message: `${filename} has no default export of a settings object; export ${example}` })),
  );
  return settings;
});

export const loadSettings = Effect.fn("loadSettings")(function* (root: string, source: "current" | "historical" = "current") {
  const file = (yield* Path.Path).resolve(root, SETTINGS_FILE);
  const settings = yield* readSettingsModule(file, SETTINGS_FILE, "defineConfig({ ... }) from @avi2dg/checks/config");
  if (settings === undefined) return { values: {}, locations: {} } satisfies LoadedSettings;
  if (Object.hasOwn(settings, "localTests")) {
    return yield* new Usage({ message: `${SETTINGS_FILE} key localTests is no longer read; use test.allowAgentRunsOutsideCI instead` });
  }
  yield* refuseUnknownSettings(SETTINGS_FILE, settings, SETTING_KEYS, Object.keys(Settings.fields));
  const normalized = { ...settings };
  const locations: Partial<Record<SettingKey, string>> = {};
  for (const [section, keys] of Object.entries(GROUPED_KEYS)) yield* normalizeSection(normalized, locations, section, keys);
  for (const key of flatKeysPresent(settings)) {
    if (key === "agentTests" && (settings[key] === undefined || !Object.hasOwn(yield* decodeSetting(key, AgentTests, settings[key], key), "allowLocal"))) continue;
    locations[key] ??= key;
    if (source === "current") yield* reportDeprecation(file, key);
  }
  return { values: normalized, locations } satisfies LoadedSettings;
});

function oldPlaceName(old: OldPlace): string {
  return "file" in old ? old.file : `${MANIFEST} checks.${old.manifestKey}`;
}

const holdsOldPlace = Effect.fn("holdsOldPlace")(function* (root: string, old: OldPlace) {
  const fs = yield* FileSystem.FileSystem;
  const file = (yield* Path.Path).join(root, "file" in old ? old.file : MANIFEST);
  if (!(yield* fs.exists(file))) return false;
  if ("file" in old) return true;
  const { checks } = yield* fs.readFileString(file).pipe(
    Effect.flatMap(decodeOldManifest),
    Effect.mapError((cause) => new Usage({ message: `cannot read ${MANIFEST}: ${cause.message}` })),
  );
  return checks !== undefined && Object.hasOwn(checks, old.manifestKey);
});

export const refuseOldPlace = Effect.fn("refuseOldPlace")(function* (root: string, key: SettingKey, old: OldPlace) {
  if (!(yield* holdsOldPlace(root, old))) return;
  const destination = isOldBrowserKey(key) ? browserSettingDestination(key) : `the ${settingPath(key)} key of ${SETTINGS_FILE}`;
  return yield* new Usage({ message: `${oldPlaceName(old)} is no longer read; move it to ${destination}` });
});

export const decodeSettingAt = Effect.fn("decodeSettingAt")(function* <A>(location: string, schema: Schema.Decoder<A>, value: unknown) {
  return yield* Schema.decodeUnknownEffect(schema)(value, { onExcessProperty: "error" }).pipe(
    Effect.mapError(({ message }) => new Usage({ message: `${location} does not decode: ${message}` })),
  );
});

export const decodeSetting = Effect.fn("decodeSetting")(function* <A>(key: SettingKey, schema: Schema.Decoder<A>, value: unknown, location = settingPath(key)) {
  return yield* decodeSettingAt(`${SETTINGS_FILE} key ${location}`, schema, value);
});

export const decodeMutationShardCount = (value: unknown, location?: string): Effect.Effect<number | undefined, Usage> => decodeSetting("mutationShardCount", Schema.UndefinedOr(MutationShardCount), value, location);

export const readSetting = Effect.fn("readSetting")(function* <A>(root: string, key: SettingKey, schema: Schema.Decoder<A>, old: OldPlace) {
  yield* refuseOldPlace(root, key, old);
  const settings = yield* loadSettings(root);
  const value = settings.values[key];
  if (value === undefined) return undefined;
  return yield* decodeSetting(key, schema, value, settingLocation(settings.locations, key));
});
