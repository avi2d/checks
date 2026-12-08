export const ACQUISITION_JOB = "acquisition";

export const retryJobOf = (name: string): string => `${name}-retry`;

export const shardsOutputOf = (name: string): string => `${name}-shards`;

export type Retryable = { readonly name: string; readonly shards: number | undefined; readonly waits: readonly string[] };

// One word per job: name, then /count when it runs as shards, then :need,need for the jobs with a retry it waits for.
export const retryableWord = ({ name, shards, waits }: Retryable): string => name + (shards === undefined ? "" : `/${shards}`) + (waits.length === 0 ? "" : `:${waits.join(",")}`);

const WORD = /^([A-Za-z_][A-Za-z0-9_-]*)(?:\/([1-9][0-9]*))?(?::([A-Za-z0-9_,-]+))?$/;

export function retryablesOf(text: string): readonly Retryable[] | string {
  const retryables: Retryable[] = [];
  for (const word of text.split(/\s+/).filter((part) => part !== "")) {
    const match = WORD.exec(word);
    if (match === null) return word;
    const [, name = "", shards, waits] = match;
    retryables.push({ name, shards: shards === undefined ? undefined : Number(shards), waits: waits === undefined ? [] : waits.split(",").filter((need) => need !== "") });
  }
  return retryables;
}
