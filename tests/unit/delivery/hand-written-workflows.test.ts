import { expect, test } from "bun:test";
import { NO_CALLER_OPTIONS } from "../../../src/delivery/caller-options.ts";
import { DEFAULT_CI_JOBS } from "../../../src/delivery/ci-jobs.ts";
import { differencesOf, handWrittenCollisionsOf, requiredSet, type KeptFiles } from "../../../src/delivery/workflow-set.ts";
import type { CallerSet } from "../../../src/delivery/site-names.ts";

const CODE: CallerSet = { kind: "code", ci: DEFAULT_CI_JOBS.code, options: NO_CALLER_OPTIONS };
const PROJECT: KeptFiles = { kit: false, handWrittenFiles: [] };

const QASE = { name: "qase.yml", text: "name: qase\non:\n  workflow_run:\n    workflows: [ci]\n    types: [completed]\n" };

test("a listed hand-written workflow is kept while an unlisted extra file is still reported for deletion", () => {
  const present = [...requiredSet(CODE, false), QASE, { name: "pages.yml", text: "name: pages\n" }];
  const kept = { kit: false, handWrittenFiles: ["qase.yml"] };
  expect(differencesOf(CODE, present, kept).map(({ kind, name }) => [kind, name])).toEqual([["extra", "pages.yml"]]);
  expect(differencesOf(CODE, present, PROJECT).map(({ kind, name }) => [kind, name])).toEqual([["extra", "qase.yml"], ["extra", "pages.yml"]]);
});

test("listing a file the set writes is named as a collision and never exempts that file from the byte comparison", () => {
  const handEdited = { name: "ci.yml", text: "name: ci\n" };
  const kept = { kit: false, handWrittenFiles: ["qase.yml", "ci.yml", "advisories.yml"] };
  expect(handWrittenCollisionsOf(CODE, kept)).toEqual(["ci.yml", "advisories.yml"]);
  const present = [...requiredSet(CODE, false).filter(({ name }) => name !== "ci.yml"), handEdited, { name: "advisories.yml", text: "name: advisories\n" }];
  expect(differencesOf(CODE, present, kept).map(({ kind, name }) => [kind, name])).toEqual([["differs", "ci.yml"], ["differs", "advisories.yml"]]);
});
