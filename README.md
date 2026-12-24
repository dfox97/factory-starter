# Factory starter

A small software factory. It takes a ticket, has an agent plan it, waits for your approval, has an agent build it, runs your checks and opens a draft pull request. You do the merging.

It runs from the command line and has no runtime dependencies: only Node 24 or newer, Git and [Claude Code](https://claude.com/claude-code). It runs on Linux and is written to work on macOS, which has not been tested yet. On Windows, use WSL.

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

`allow` lists the shell commands the agent may run while building. `agent.model` can be changed for all stages, or for one stage with `agent: { model: "haiku" }`. If your Claude Code login or provider is configured in your user settings, add `settingSources: ["user", "project"]`.

## What it saves

| Checkpoint   | Where                              | What it is for                         |
| ------------ | ---------------------------------- | -------------------------------------- |
| Progress     | SQLite, built into Node            | Finished stages are never repeated     |
| Conversation | The agent's session ID, in SQLite  | An interrupted agent carries on        |
| Code         | A private Git commit after a stage | `rollback` returns to a good state     |
| Summary      | The `history` table in SQLite      | A plain-text record, ready for search  |

After a crash, `./factory resume` waits for the old agent if it is still working, uses its result if it finished, and otherwise resumes its session. It does that by itself once. After that it asks you to retry, roll back or cancel.

Everything is under `~/.factory-starter`. Finished runs are not deleted automatically.

## Change it

- **What a stage does:** edit its Markdown file in [`stages/`](stages). The lines at the top say whether it may change code, which documents it reads and what it produces.
- **Which stages run:** edit `workflows` in the settings file. `check` and `draft-pr` are built in. Any other name is a file in `stages/`.
- **Which tools it uses:** agents, trackers and code hosts are adapters. Write a file that returns the interface from [`src/types.ts`](src/types.ts), then add it to [`src/adapters.ts`](src/adapters.ts). An agent only needs to say how to start it and how to read its output.

### Adding Jira

This is the next piece to build. Copy [`src/trackers/file.ts`](src/trackers/file.ts) to `jira.ts` and have `ticket(key)` fetch the issue with `fetch`. Jira Cloud's v3 API returns descriptions as structured JSON (Atlassian Document Format), which needs turning into text. Jira Data Center uses the v2 API and plain text. Keep the token in an environment variable.

## Safety

- Agents and checks do not receive your GitHub token or any other environment variable that is not on a short list. The factory does the pushing.
- Planning can only read files. Building can edit files in its own copy of the repository and run the commands in `allow`.
- Only the exact code that passed the checks is delivered, always as a draft.
- **There is no sandbox.** Agents and checks run as you, on your machine, so an allowed command such as `npm` can run any code and read your files. Use it with repositories you trust, or run the whole factory in a container or virtual machine.
- Checkpoints cannot undo effects outside the repository, such as a database change.

## Tests

```bash
npm run typecheck
npm test
```

They drive the real command line with a scripted stand-in for Claude Code, and kill processes part-way to test recovery. No network or model is used.
