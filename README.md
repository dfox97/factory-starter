# Factory starter

A small software factory. It takes a ticket, has an agent plan it, waits for your approval, has an agent build it, runs your checks and opens a draft pull request. You do the merging.

It runs from the command line and has no runtime dependencies: only Node 24 or newer, Git and [Claude Code](https://claude.com/claude-code). It can use your [dev container](#run-in-a-dev-container), but does not need one. It runs on Linux and is written to work on macOS, which has not been tested yet. On Windows, use WSL.

## Try it

```bash
npm install          # only needed for type-checking
./factory doctor     # checks your setup
./factory start DEMO-1
```

The example ticket adds a small feature to this repository. You are shown a plan and asked to approve it. The result is a new local branch, and nothing leaves your machine.

Run `./factory` to see every command. When a run needs you, it prints what you can do next.

## Use it on a real repository

Edit [`factory.config.ts`](factory.config.ts):

```ts
codeHost: { use: "github", repository: "owner/name" },
checks: ["npm ci", "npm test"],
```

Set `GITHUB_TOKEN` to a fine-grained token for that repository with **Contents** and **Pull requests** write access, then run `./factory doctor` again. For GitHub Enterprise Server, also set `url` and `apiUrl`. Behind a company proxy, set `NODE_USE_ENV_PROXY=1`.

Checks start without ignored files such as `node_modules`, because those are not delivered. Begin with whatever installs them.

`allow` lists the shell commands the agent may run while building. `agent.model` can be changed for all stages, or for one stage with `agent: { model: "haiku" }`. If your Claude Code login or provider is configured in your user settings, add `settingSources: ["user", "project"]`. AWS and Google credentials are only passed to the agent if `CLAUDE_CODE_USE_BEDROCK` or `CLAUDE_CODE_USE_VERTEX` is set. Anything else it needs goes in `agent.env`.

## Run in a dev container

If the repository has a `devcontainer.json`, agents and checks can run in it instead of directly on your machine. You need Docker and the [Dev Container CLI](https://github.com/devcontainers/cli) (`npm install -g @devcontainers/cli`).

```ts
runIn: {
  use: "devcontainer",
  // Only if the container does not already include Claude Code:
  features: {
    "ghcr.io/devcontainers/features/node:1": {},
    "ghcr.io/anthropics/devcontainer-features/claude-code:1.0": {},
  },
},
```

**Signing in.** Your login on this machine is not shared with the container. Run `claude setup-token` and set `CLAUDE_CODE_OAUTH_TOKEN`, or set `ANTHROPIC_API_KEY`. The factory passes it to the agent but not to checks.

**What to expect.** Each run gets its own container, including any Compose services, and it is removed when the run finishes or is cancelled. Until then it stays up, even while waiting for you. On Linux, `remoteUser` must not be root, or the files it makes could not be cleaned up.

**What it protects.** Agents and checks see the run's copy of the code and whatever `devcontainer.json` shares, not the rest of your files. It is still only as strict as that file, and network access is open unless the file limits it. `initializeCommand` always runs on your machine, and it runs again if a stopped container has to be restarted, by which time an agent may have edited a script it calls. `${localEnv:NAME}` is empty unless you list the name in `runIn.env`, so a GitHub token is not shared by accident.

## What it saves

| Checkpoint   | Where                              | What it is for                         |
| ------------ | ---------------------------------- | -------------------------------------- |
| Progress     | SQLite, built into Node            | Finished stages are never repeated     |
| Conversation | The agent's session ID, in SQLite  | An interrupted agent carries on        |
| Code         | A private Git commit after a stage | `rollback` returns to a good state     |
| Summary      | The `history` table in SQLite      | A plain-text record, ready for search  |

After a crash, `./factory resume` waits for the old agent if it is still working, uses its result if it finished, and otherwise resumes its session. It does that by itself once. After that it asks you to retry, roll back or cancel. When checks have failed, `retry` on its own runs just the checks again, for example after you fix something by hand. With `--note` it goes back to the agent.

Everything is under `~/.factory-starter`. Finished runs are not deleted automatically.

## Change it

- **What a stage does:** edit its Markdown file in [`stages/`](stages). The lines at the top say whether it may change code, which documents it reads and what it produces.
- **Which stages run:** edit `workflows` in the settings file. `check` and `draft-pr` are built in. Any other name is a file in `stages/`.
- **Which tools it uses:** agents, trackers, code hosts and environments are adapters. Write a file that returns the interface from [`src/types.ts`](src/types.ts), then add it to [`src/adapters.ts`](src/adapters.ts). An agent only needs to say how to start it and how to read its output.

### Adding Jira

This is the next piece to build. Copy [`src/trackers/file.ts`](src/trackers/file.ts) to `jira.ts` and have `ticket(key)` fetch the issue with `fetch`. Jira Cloud's v3 API returns descriptions as structured JSON (Atlassian Document Format), which needs turning into text. Jira Data Center uses the v2 API and plain text. Keep the token in an environment variable.

## Safety

- Agents and checks do not receive your GitHub token or any other environment variable that is not on a short list. The factory does the pushing.
- The agent can only read files while planning. Building can edit files in its own copy of the repository and run the commands in `allow`.
- The target repository's own `.claude/settings.json` applies in every stage, including its hooks and any commands it allows.
- Only the exact code that passed the checks is delivered, always as a draft. The factory only ever replaces a branch it pushed itself.
- **By default there is no sandbox.** Agents and checks run as you, on your machine, so an allowed command such as `npm` can run any code and read your files. Use it with repositories you trust, or in a [dev container](#run-in-a-dev-container).
- Checkpoints cannot undo effects outside the repository, such as a database change.

## Tests

```bash
npm run typecheck
npm test
```

They drive the real command line with a scripted stand-in for Claude Code, and kill processes part-way to test recovery. No model is used. The dev container tests use real containers, and are skipped without Docker and the Dev Container CLI.
