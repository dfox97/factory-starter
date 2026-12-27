# Software factory

A light process that takes a rough ticket to a draft pull request. It is Markdown, YAML and shell, run by a coding agent. A person decides what gets built and does every merge.

**Refine → choose a lane → build → check and review → draft pull request**

## Use it

You need Git, the [GitHub CLI](https://cli.github.com) signed in, and a coding agent such as Claude Code.

1. **Refine:** `/refine-ticket 12`, or paste the ticket after the command. It reads the code, asks what it cannot work out, and shows you a spec. You agree the spec and choose the lane.
2. **Build:** `/build-ticket 12`. It builds on its own branch, runs `check.sh` and the reviewers, and opens a draft.
3. **Review and merge** the pull request yourself.

| Lane | What it means |
| --- | --- |
| `ready-for-human` | You approve the plan and the pull request. The default. |
| `ready-for-agent` | It runs without stopping to ask. You still start it, and you still review and merge. |

To try it safely, ask `refine-ticket` for a dry run, then use `/build-ticket --dry-run <spec file>`. It makes a local branch and local files, and nothing on GitHub.

## Set it up in another repo

Copy `factory/`, the two skills, the `review-*.md` agents and `.claude/settings.json`, merging that last one if you already have it. Then:

- Add your build, test and lint commands to the list at the bottom of `check.sh`. Keep the "factory config" line.
- Narrow the reviewers' `paths` in `factory.yaml` if you want to.
- Start a new session. One that was already open may not find the reviewers.
- Protect the default branch on GitHub and require a review. The settings file stops Claude Code running `gh pr merge`, but only GitHub can stop every route.

**Models and tools.** No file names a model, and `check.sh` fails if one does, so the model you have selected does the work. The skills use the [Agent Skills](https://agentskills.io) format. An agent that does not look in `.claude/` can be told to follow the `SKILL.md` file. Read-only reviewers and the merge block are enforced by Claude Code, so set up the same limits in any other tool.

## Reviewers

- **Add:** write `.claude/agents/review-NAME.md`, using `review-security.md` as the pattern, and add `NAME` to `factory.yaml`.
- **Trial:** start with `mode: trial`. Its findings appear in pull requests but block nothing. Switch to `on` once they are reliably real and useful. Then critical and high findings block.
- **Remove:** delete the file and the entry. Use `mode: off` to pause it.

`check.sh` fails if the file and the entry do not match, or if a reviewer could change files.

## Resume a failed ticket

Run `/build-ticket 12` again. It picks up from the plan on the issue and the commits on the branch.

- **If it handed over**, read the "Factory handover" comment and answer it on the issue first. It then gets a new set of fix rounds.
- **If it crashed**, resume on the same machine, because the branch is only pushed with a draft or a handover.

## Run records

Each build writes a JSON file to `factory/runs/`, which Git ignores: ticket, lane, phase reached, result, fix rounds, times and cost. `null` means it was not measured. The cost is normally `null`, because agents rarely see their own.

## Next

Later, adding the `ready-for-agent` label could start the same `build-ticket` skill in GitHub Actions, through [GitHub Agentic Workflows](https://github.github.com/gh-aw/). Its [`label_command`](https://github.github.com/gh-aw/reference/triggers/) trigger starts a run from a label, and its safe outputs can open a draft without giving the agent write access. This is not built. First:

- Several real tickets have gone through the agent lane by hand, with few handovers and no serious problems found in review.
- `check.sh` runs your real tests, and they catch mistakes.
- The security reviewer is `on`, and its findings are trusted.
- The default branch is protected, and only trusted people can add the label or edit a spec once it has it.
- The job has its own limited credentials, a spending limit and a time limit.
- `build-ticket` leaves its GitHub writes to safe outputs, and keeps the label, which `label_command` removes by default.
- CI runs on the drafts it opens. By default, pull requests opened with the workflow's own token do not start CI.
