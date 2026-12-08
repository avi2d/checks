import { Console, Data, Effect, Schema } from "effect";
import { ACQUISITION_JOB, retryJobOf } from "../retry-jobs.ts";
import { optionalInput } from "./lib/inputs.ts";

class RequireSuccessError extends Data.TaggedError("RequireSuccessError")<{ readonly message: string }> {}

const wordsOf = (text: string) => text.split(/\s+/).filter((word) => word !== "");

const Needs = Schema.Record(Schema.String, Schema.Struct({ result: Schema.String }));
const decodeNeeds = Schema.decodeUnknownEffect(Schema.fromJsonString(Needs));

// toJSON(needs) is an object, and the name=result form never starts with a brace.
const resultPairs = Effect.fn("resultPairs")(function* (results: string) {
  if (!results.trimStart().startsWith("{")) return wordsOf(results);
  const needs = yield* decodeNeeds(results).pipe(
    Effect.mapError((issue) => new RequireSuccessError({ message: `require-success cannot read results as toJSON(needs): ${issue.message}` })),
  );
  return Object.entries(needs).map(([name, need]) => `${name}=${need.result}`);
});

const skipPair = (word: string) => (word.includes("=") ? word : `${word}=true`);

const nameOf = (pair: string): string => pair.slice(0, pair.indexOf("="));

const resultOf = (pair: string): string => pair.slice(pair.indexOf("=") + 1);

export function passes(pair: string, expectedSkips: ReadonlySet<string>): boolean {
  const result = resultOf(pair);
  return result === "success" || (result === "skipped" && expectedSkips.has(`${nameOf(pair)}=true`));
}

// A retry runs only when the acquisition job names a job that lost its runner, so its success stands in for that job.
export function failedPairs(pairs: readonly string[], expectedSkips: ReadonlySet<string>, retried: readonly string[]): readonly string[] {
  const results = new Map(pairs.map((pair) => [nameOf(pair), resultOf(pair)] as const));
  const helpers = new Set(retried.length === 0 ? [] : [ACQUISITION_JOB, ...retried.map(retryJobOf)]);
  return pairs.filter((pair) => {
    const name = nameOf(pair);
    if (helpers.has(name)) return !["success", "skipped"].includes(resultOf(pair));
    return !passes(pair, expectedSkips) && !(retried.includes(name) && results.get(retryJobOf(name)) === "success");
  });
}

export const main = Effect.gen(function* () {
  const results = yield* resultPairs(yield* optionalInput("RESULTS"));
  const expectedSkips = new Set(wordsOf(yield* optionalInput("SKIPS")).map(skipPair));
  const retried = wordsOf(yield* optionalInput("RETRIES"));
  if (results.length === 0) return yield* new RequireSuccessError({ message: "require-success needs at least one name=result in results" });
  const bare = results.find((pair) => !pair.includes("="));
  if (bare !== undefined) return yield* new RequireSuccessError({ message: `require-success takes name=result pairs, not '${bare}'` });
  const failed = failedPairs(results, expectedSkips, retried);
  if (failed.length > 0) {
    return yield* new RequireSuccessError({
      message: `${failed.join(" ")}, where each result must be success, or skipped where skips names it true${retried.length === 0 ? "" : ", or have a retry that succeeded"}`,
    });
  }
  yield* Console.log(results.join(" "));
});
