import { Config, Console, Data, Effect, Schema } from "effect";
import { retryablesOf, retryJobOf, shardsOutputOf, type Retryable } from "../retry-jobs.ts";
import { github, repositoryFromEnv, type Repository } from "./lib/github.ts";
import { requiredInput } from "./lib/inputs.ts";
import { writeOutputs } from "./lib/step-output.ts";

const ACTION = "acquisition";
const PAGE = 100;

// GitHub writes this annotation when it cancels a job no hosted runner took after its own retries.
const ACQUISITION_FAILURE = "The job was not acquired by Runner of type hosted even after multiple attempts";

class AcquisitionError extends Data.TaggedError("AcquisitionError")<{ readonly message: string }> {}

export const Job = Schema.Struct({
  id: Schema.Finite,
  name: Schema.String,
  status: Schema.String,
  conclusion: Schema.NullOr(Schema.String),
  runner_id: Schema.NullOr(Schema.Finite),
  steps: Schema.optional(Schema.Array(Schema.Unknown)),
});

export type Job = typeof Job.Type;

const Jobs = Schema.Struct({ jobs: Schema.Array(Job) });

export const Annotations = Schema.Array(Schema.Struct({ message: Schema.String }));

export const unassigned = (job: Job): boolean =>
  job.status === "completed" && job.conclusion === "cancelled" && (job.runner_id === null || job.runner_id === 0) && (job.steps ?? []).length === 0;

export const acquisitionFailed = (job: Job, messages: readonly string[]): boolean => unassigned(job) && messages.includes(ACQUISITION_FAILURE);

// GitHub names a matrix leg "name (value)", and a skipped matrix job keeps its bare name.
const legsOf = (name: string, jobs: readonly Job[]): readonly Job[] => jobs.filter((job) => job.name === name || (job.name.startsWith(`${name} (`) && job.name.endsWith(")")));

const shardOf = (name: string, leg: Job): number | undefined => {
  const value = Number(leg.name.slice(name.length + 2, -1));
  return leg.name === name || !Number.isInteger(value) ? undefined : value;
};

const passedEveryLeg = (name: string, jobs: readonly Job[]): boolean => {
  const legs = legsOf(name, jobs);
  return legs.length > 0 && legs.every((leg) => leg.conclusion === "success");
};

export type Plan = { readonly retry: readonly string[]; readonly shards: Readonly<Record<string, readonly number[]>> };

const everyShard = (count: number): readonly number[] => Array.from({ length: count }, (_, index) => index + 1);

// A job runs again when every leg passed or lost its runner and one did lose it,
// or when it skipped because a job it waits for lost its runner and every other test job it waits for passed.
export function retryPlan(retryables: readonly Retryable[], jobs: readonly Job[], lost: (job: Job) => boolean): Plan {
  const byName = new Map(retryables.map((retryable) => [retryable.name, retryable] as const));
  const decided = new Map<string, readonly Job[] | undefined>();
  const legsToRetry = (name: string, trail: readonly string[]): readonly Job[] | undefined => {
    if (decided.has(name)) return decided.get(name);
    const legs = legsOf(name, jobs);
    const lostLegs = legs.filter(lost);
    const ownLoss = lostLegs.length > 0 && legs.every((leg) => leg.conclusion === "success" || lost(leg));
    const waits = (byName.get(name)?.waits ?? []).filter((need) => byName.has(need) && !trail.includes(need));
    const retried = (need: string): boolean => legsToRetry(need, [...trail, need]) !== undefined;
    const waitedLoss =
      !ownLoss && legs.length > 0 && legs.every((leg) => leg.conclusion === "skipped") && waits.some(retried) && waits.every((need) => passedEveryLeg(need, jobs) || retried(need));
    const chosen = ownLoss ? lostLegs : waitedLoss ? legs : undefined;
    decided.set(name, chosen);
    return chosen;
  };
  const retried = retryables.filter(({ name }) => legsToRetry(name, [name]) !== undefined);
  const shards = Object.fromEntries(
    retried.flatMap(({ name, shards: count }) => {
      if (count === undefined) return [];
      const numbers = (decided.get(name) ?? []).flatMap((leg) => {
        const shard = shardOf(name, leg);
        return shard === undefined ? [] : [shard];
      });
      return [[name, numbers.length === 0 ? everyShard(count) : numbers] as const];
    }),
  );
  return { retry: retried.map(({ name }) => name), shards };
}

const jobsOfAttempt = Effect.fn("jobsOfAttempt")(function* (repository: Repository, run: string, attempt: string) {
  const jobs: Job[] = [];
  for (let page = 1; ; page += 1) {
    const listed = yield* github(repository, Jobs, "GET", `/actions/runs/${run}/attempts/${attempt}/jobs?per_page=${PAGE}&page=${page}`);
    jobs.push(...listed.jobs);
    if (listed.jobs.length < PAGE) return jobs;
  }
});

const messagesOf = (repository: Repository, job: Job) =>
  github(repository, Annotations, "GET", `/check-runs/${job.id}/annotations?per_page=${PAGE}`).pipe(Effect.map((annotations) => annotations.map(({ message }) => message)));

export const main = Effect.gen(function* () {
  const repository = yield* repositoryFromEnv(ACTION);
  const retryables = retryablesOf(yield* requiredInput(ACTION, "jobs", "JOBS"));
  if (typeof retryables === "string") return yield* new AcquisitionError({ message: `acquisition cannot read ${retryables} in jobs, which takes name, name/shards or name:need,need` });
  const run = yield* Config.String("GITHUB_RUN_ID");
  const attempt = yield* Config.String("GITHUB_RUN_ATTEMPT");
  const jobs = yield* jobsOfAttempt(repository, run, attempt);
  const lost = new Set<number>();
  for (const job of jobs.filter(unassigned)) {
    if (acquisitionFailed(job, yield* messagesOf(repository, job))) {
      lost.add(job.id);
      yield* Console.log(`${job.name} lost its runner before any step ran: ${ACQUISITION_FAILURE}`);
    }
  }
  const plan = retryPlan(retryables, jobs, (job) => lost.has(job.id));
  yield* Console.log(plan.retry.length === 0 ? "no job lost its runner, so no job runs again" : `runs again: ${plan.retry.map(retryJobOf).join(" ")}`);
  yield* writeOutputs({
    retry: JSON.stringify(plan.retry),
    ...Object.fromEntries(Object.entries(plan.shards).map(([name, shards]) => [shardsOutputOf(name), JSON.stringify(shards)])),
  });
  return true;
});
