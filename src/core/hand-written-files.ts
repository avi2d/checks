import { Schema } from "effect";

const WorkflowFileName = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._-]*\.ya?ml$/u, { message: "is not a workflow file name, such as qase.yml" }),
);

const HAND_WRITTEN_FILES_ANNOTATIONS = {
  description: "The names of workflow files under .github/workflows that the repository writes by hand beside the generated set, which checks-workflows keeps instead of deleting. The name of any file of the set, required or optional, is refused, whether or not the file is present.",
  default: [],
};

export const HandWrittenFiles = Schema.Array(WorkflowFileName).annotate(HAND_WRITTEN_FILES_ANNOTATIONS).check(
  Schema.makeFilter((names) => new Set(names).size === names.length || "names a file twice", HAND_WRITTEN_FILES_ANNOTATIONS),
);
