# Software factory

Turns a ticket into a plan you can approve, for any Git repo on your machine.

You choose a repo and paste a ticket. A coding agent reads the code and writes a plan. You approve it, or say what to change.

## Start it

You need [Node](https://nodejs.org) 24 or newer, Git, and a signed-in coding agent on your PATH. Use [Claude Code](https://claude.com/claude-code) 2.1.257 or newer, the [Codex CLI](https://developers.openai.com/codex/cli), or both.

```bash
npm start
```

This opens http://localhost:4400. To use another port, run `PORT=4401 npm start`.

Choose Claude Code or Codex separately for ticket refinement and planning. Both model pickers load their catalogs from the installed CLI. After updating either CLI, return to the factory tab or reload the page to see the refreshed list. Claude Code may list the latest model in a family under an alias such as `opus`. The factory shows the model name reported by the CLI and saves the alias, so it follows the CLI's selection as the alias changes.

Account usage shows the percentage used and local reset time for each agent's five-hour and seven-day limits. The factory asks the signed-in CLIs for these limits without sending a prompt. Windows that the installed CLI or account does not report appear as unavailable.

## Good to know

- **Planning uses read-only access.** Claude Code is limited to reading and searching the chosen repo. Codex starts in that repo and can run commands in its read-only sandbox, which may allow reads outside the repo. Both agents can read ignored files such as `.env`.
- **It is only on your machine.** Nobody else can open the page. The agent does send the code it reads to its model provider, as it does when you use it directly.
- **Each run is a file** in `runs/`, which Git ignores. Delete the file to remove the run, then restart the factory.
- **Costs** are what the agent reports. If part of a run could not be measured, the page says "Not measured".

## Change it

| To change | Edit |
| --- | --- |
| What a good plan looks like | `prompts/plan.md` |
| The model | Choose it in the factory. `FACTORY_MODEL` overrides the Claude default. |
| The coding agent | Choose it in the factory for each phase. |
| The page | `ui/` |

Run the tests with `npm test`. They use a stand-in agent, so they cost nothing.

To add a harness, register its runner, model catalog, model ID validation, and account usage lookup in `agent.ts`. The factory builds both agent pickers from that registry. A harness can expose models from multiple providers by returning display names and model IDs that its runner can resolve.

## Phases

1. **Plan**: done.
2. **Build** the plan in a separate copy, run the repo's checks and show the diff.
3. **Review** it with a security reviewer, with up to two rounds of fixes.
4. **GitHub**: sign in, choose a repo and issue, and get a draft pull request.
5. **MCP**: the same actions, from other AI tools.

A person approves every plan and does every merge.
