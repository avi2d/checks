import { PLAYWRIGHT_USES, runnerOf } from "./ci-jobs.ts";
import wholeTreeRun from "./full-set/whole-tree-run.txt";
import { CHECKOUT, DOWNLOAD, UPLOAD, nixVersionCheck, stepLines } from "./full-set/steps.ts";
import { fullAdvisories, fullDocs, fullFlake, fullRequiredSet } from "./full-set.ts";
import { mutationWorkflow } from "./full-set/mutation.ts";
import type { CallerSet } from "./site-names.ts";

// npm trusted publishing names the kit's release.yml, so a kit release file the set does not write stays as the kit holds it.
const KIT_OWN = ["release.yml", "release-pr.yml"];

// A private repository's pull request text reaches no public reader, so the set writes no scan there and keeps one it holds.
const HELD_SCAN = "pr-text.yml";

export type KeptFiles = { readonly kit: boolean; readonly handWrittenFiles: readonly string[] };

// A listed name the set writes stays judged as the set's file, so listing it never lets a project replace the kit's text.
export function isIgnoredWorkflow(name: string, { kit, handWrittenFiles }: KeptFiles, generated: readonly string[]): boolean {
  const keptByHand = name === HELD_SCAN || (kit && KIT_OWN.includes(name)) || handWrittenFiles.includes(name);
  return keptByHand && !generated.includes(name);
}

export function generatedNamesOf(set: CallerSet, kit: boolean): readonly string[] {
  return [...requiredSet(set, kit), ...byHandSet(set, kit)].map(({ name }) => name);
}

export function handWrittenCollisionsOf(set: CallerSet, { kit, handWrittenFiles }: KeptFiles): readonly string[] {
  const generated = generatedNamesOf(set, kit);
  return handWrittenFiles.filter((name) => generated.includes(name));
}

export type WorkflowFile = { readonly name: string; readonly text: string };

export type Difference =
  | { readonly kind: "missing"; readonly name: string }
  | { readonly kind: "extra"; readonly name: string }
  | { readonly kind: "differs"; readonly name: string; readonly lines: readonly DifferentLine[] };

type DifferentLine = { readonly line: number; readonly holds: string | undefined; readonly writes: string | undefined };

const mutationFile = (set: Pick<CallerSet, "mutationShardCount">): WorkflowFile => ({ name: "mutation.yml", text: mutationWorkflow(set.mutationShardCount) });

export function scheduledFlakeOf({ kind, options }: CallerSet): WorkflowFile | undefined {
  return kind === "code" && options.flakeCron !== undefined ? fullFlake(options) : undefined;
}

export function requiredSet(set: CallerSet, kit: boolean): readonly WorkflowFile[] {
  const scheduledFlake = scheduledFlakeOf(set);
  const required = [...fullRequiredSet(set, kit), ...(scheduledFlake === undefined ? [] : [scheduledFlake])];
  if (kit) return required;
  const browsers = [...new Set([...(set.kind === "site" ? ["chromium", "webkit"] : []), ...set.ci.tests.flatMap((job) => job.browsers.split(/\s+/).filter(Boolean))])].join(" ");
  const playwright = browsers === "" ? "" : `      - uses: ${PLAYWRIGHT_USES}\n        with:\n          browsers: ${browsers}\n`;
  const nix = nixVersionCheck(set.options.setupNix).flatMap((step) => stepLines(step, "      ")).join("\n");
  const text = wholeTreeRun
    .replaceAll("__RUNNER__", runnerOf(set.options.publicRepository))
    .replaceAll("__CHECKOUT__", CHECKOUT)
    .replaceAll("__UPLOAD__", UPLOAD)
    .replaceAll("__DOWNLOAD__", DOWNLOAD)
    .replace("__PLAYWRIGHT__\n", playwright)
    .replace("__NIX__\n", nix === "" ? "" : nix + "\n");
  return [...required, mutationFile(set), { name: "whole-tree-run.yml", text }];
}

// An optional file may be absent, but a present one holds exactly this text.
export function byHandSet(set: CallerSet, kit: boolean): readonly WorkflowFile[] {
  const { advisoriesCron, flakeCron, pages } = set.options;
  const docs = pages === undefined ? [] : [fullDocs(pages)];
  const advisories = fullAdvisories(advisoriesCron);
  return set.kind === "site" ? [advisories, ...docs] : [advisories, ...(kit ? [mutationFile(set)] : []), ...(flakeCron === undefined ? [fullFlake(set.options)] : []), ...docs];
}

export function differentLines(holds: string, writes: string): readonly DifferentLine[] {
  const held = holds.split("\n");
  const written = writes.split("\n");
  return Array.from({ length: Math.max(held.length, written.length) }, (_, index) => ({ line: index + 1, holds: held[index], writes: written[index] })).filter(
    ({ holds: one, writes: other }) => one !== other,
  );
}

export function differencesOf(set: CallerSet, present: readonly WorkflowFile[], kept: KeptFiles): readonly Difference[] {
  const required = requiredSet(set, kept.kit);
  const byHand = byHandSet(set, kept.kit);
  const generated = [...required, ...byHand].map(({ name }) => name);
  const ignored = (name: string): boolean => isIgnoredWorkflow(name, kept, generated);
  const held = new Map(present.filter(({ name }) => !ignored(name)).map(({ name, text }) => [name, text]));
  const known = new Set(generated);
  const judged = [...required, ...byHand.filter(({ name }) => held.has(name))];
  return [
    ...judged.flatMap((file): readonly Difference[] => {
      const text = held.get(file.name);
      if (text === undefined) return [{ kind: "missing", name: file.name }];
      if (text === file.text) return [];
      return [{ kind: "differs", name: file.name, lines: differentLines(text, file.text) }];
    }),
    ...present.filter(({ name }) => !known.has(name) && !ignored(name)).map(({ name }): Difference => ({ kind: "extra", name })),
  ];
}

const shown = (text: string | undefined): string => (text === undefined ? "no line" : JSON.stringify(text));

export function differenceLines(path: string, difference: Difference): readonly string[] {
  if (difference.kind === "missing") return [`  ${path}: missing`];
  if (difference.kind === "extra") return [`  ${path}: no file of the set, so delete it`];
  return [
    `  ${path}: differs from the file checks-workflows writes`,
    ...difference.lines.map(({ line, holds, writes }) => `    line ${line}: holds ${shown(holds)}, checks-workflows writes ${shown(writes)}`),
  ];
}
