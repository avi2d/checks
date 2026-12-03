---
kind: reference
audience: consumers
---
# checks-pr-text

`checks-pr-text` scans the title, the body and every comment of a public pull request for a secret or a term of the private pack.

## What it checks

It scans the title, the body, each conversation comment, each review and each review comment, with the rules [checks-secrets](checks-secrets.md) runs on a commit.
GitHub withholds Actions secrets from fork and Dependabot pull request and review events.
A fork's pull request event skips the scan, and its review events skip the job.
Dependabot pull request and review events skip the scan unless a Dependabot secret supplies the pack.
It adds the private pack when `CHECKS_SECRETS_PACK` names one, as [The private pack](checks-secrets.md#the-private-pack) describes, and its last line says whether the pack ran.
With `CHECKS_SECRETS_PACK` set but the pack unable to serve, it exits 2 and scans nothing.
It reads the text as it stands now, so a text edited clean passes on the next run.
A finding names the text, its line and its rule, and never the matched text.
A finding location prints as it stands, such as a link.
So a term inside a repository name shows there.
That location is already public in the scanned pull request.

Deleting a finding from the current text leaves it in GitHub's edit history of that text, which the text's edit menu deletes revision by revision.
The timeline keeps a renamed title's old text, and only GitHub Support removes it.

## What it reads

It calls `gh api` with `GH_TOKEN` for the pull request and its three kinds of comment, in the repository of the checkout's remote.
It reads the path of the private pack from `CHECKS_SECRETS_PACK`, and the kit's rules from `src/delivery/gitleaks.toml` in the installed package.
It writes each text to a file in a temporary directory, and deletes the directory when the scan ends.

## Arguments

| Argument | Meaning |
| --- | --- |
| `<pull-request-number>` | the number of the pull request to scan |

## Exit codes

| Code | Result |
| --- | --- |
| 0 | No text carries a secret or a term of the pack. |
| 1 | A text carries a secret or a term of the pack. |
| 2 | The argument is not one pull request number, `gh api` fails, no verified scanner is at hand, gitleaks fails, or `CHECKS_SECRETS_PACK` is set and the pack cannot serve. |

## Sample output

```
pr-text: pull request 42 carries 2 secret(s) or private term(s); delete each from the text it names, and delete the revision GitHub keeps in that text's edit history:
  the body:3 private-domain: A domain the private pack lists
  https://github.com/owner/repo/pull/42#issuecomment-1:1 private-name: A name form the private pack lists
pr-text: the kit's rules and the private pack CHECKS_SECRETS_PACK names ran
```

## When it runs

A public repository runs it from `.github/workflows/pr-text.yml` on eligible pull request and comment events.
[checks-workflows](checks-workflows.md) writes that file with `--write` and fails when it is missing or differs, and [checks-setup](checks-setup.md) writes it in a new repository.
The file starts on these events:

```yaml
on:
  pull_request:
    types: [opened, edited, synchronize, reopened]
  issue_comment:
    types: [created, edited, deleted]
  pull_request_review:
    types: [submitted, edited]
  pull_request_review_comment:
    types: [created, edited, deleted]
```

The job writes the pack from a secret, as [The private pack](checks-secrets.md#the-private-pack) shows, then runs `bunx checks-pr-text` with the pull request's number.
An issue comment on an issue that is no pull request skips the job.
It skips the scan when the secret is unavailable, as [When the pack is unavailable](#when-the-pack-is-unavailable) says.
The job reads the text through the API and checks out the default branch, not the pull request's code.
The job posts its result as a `pr-text` status on the head commit when the event has a writable token.
Fork pull request events and Dependabot pull request and review events skip that step.
The `issue_comment` event runs the default branch's copy of the file.
The `pull_request`, `pull_request_review` and `pull_request_review_comment` events run the pull request's copy from its merge ref.
The job skips fork reviews because those events receive no secret.
GitHub starts no `pull_request` run while the pull request has a merge conflict.
Title and body edits during that conflict start no scan.
An `issue_comment` event can scan the current text of a conflicting or fork pull request with the repository secret.
Without that comment event, fork text stays unscanned.
The kit's suite checks the file `checks-workflows` writes before a consumer merges it.

## When the pack is unavailable

The workflow skips the scan when its `CHECKS_SECRETS_PACK` secret input is empty, instead of failing.
An empty input means the secret is unset, empty, or withheld from the event.
The notice and job summary say `CHECKS_SECRETS_PACK is unavailable, so the steps that read it skip`.
When the status step runs, it posts a `pr-text` success status with the description `scan skipped: CHECKS_SECRETS_PACK is unavailable`.
A skip is a coverage gap, not a pass.
No text was scanned in that run.
GitHub withholds Actions secrets from fork and Dependabot pull request and review events, even when the repository secret is set.
Dependabot runs read Dependabot secrets instead of Actions secrets.
Without a Dependabot secret named `CHECKS_SECRETS_PACK`, those runs skip the scan.
The workflow requires no Dependabot secret.
The repository secret `CHECKS_SECRETS_PACK` supplies the pack's JSON for eligible runs, as [The private pack](checks-secrets.md#the-private-pack) describes.
Fork pull request text is scanned only when an `issue_comment` event starts a run with the pack.

## Related topics

- [checks-secrets](checks-secrets.md)
- [checks-commit-title](checks-commit-title.md)
