# Software factory

Turns a ticket into a plan you can approve, for any Git repo on your machine.

You choose a repo and paste a ticket. A coding agent reads the code and writes a plan. You approve it, or say what to change.

## Start it

You need [Node](https://nodejs.org) 24 or newer, Git, and [Claude Code](https://claude.com/claude-code) 2.1.257 or newer, signed in. There is nothing to install.

```bash
npm start
```

This opens http://localhost:4400. To use another port, run `PORT=4401 npm start`.

## Good to know

- **It only reads the repo you choose.** The agent cannot change files, run commands or open your files elsewhere. It can read everything inside the repo, including ignored files such as `.env`.
- **It is only on your machine.** Nobody else can open the page. The agent does send the code it reads to its model provider, as it does when you use it directly.
- **Each run is a file** in `runs/`, which Git ignores. Delete the file to remove the run, then restart the factory.
- **Costs** are what the agent reports. If part of a run could not be measured, the page says "Not measured".

## Change it

| To change | Edit |
| --- | --- |
| What a good plan looks like | `prompts/plan.md` |
| The model | `FACTORY_MODEL=<name> npm start`. Otherwise it uses your agent's default. |
| The coding agent | `agent.ts`, the only file that knows which one is used |
| The page | `ui/` |

Run the tests with `npm test`. They use a stand-in agent, so they cost nothing.

## Phases

1. **Plan**: done.
2. **Build** the plan in a separate copy, run the repo's checks and show the diff.
3. **Review** it with a security reviewer, with up to two rounds of fixes.
4. **GitHub**: sign in, choose a repo and issue, and get a draft pull request.
5. **MCP**: the same actions, from other AI tools.

A person approves every plan and does every merge.
