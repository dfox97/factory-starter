# Working on this repository

Read `README.md` first. The aim is a factory that is small enough to understand in one sitting.

- **Prefer removing to adding.** Make the smallest change that solves the problem, and leave out options nobody has asked for.
- **Fix causes, and prove it.** Reproduce a bug with a failing test first. Then run the real thing, since stand-ins hide mistakes.
- **No runtime dependencies.** Use what Node provides. Ask before adding a development dependency.
- Node runs the TypeScript directly, so there is no build step. Use only syntax that can be erased (no enums or parameter properties) and include `.ts` in imports.
- Keep names of products such as Claude, GitHub, Docker or Jira inside their adapter. The engine only knows the interfaces in `src/types.ts`.
- All SQL stays in `src/store.ts` and all process handling in `src/process.ts`.
- Save intent before acting on it, such as the session ID before starting an agent or the commit before pushing, so a crash at any point can be recovered from.
- Never pass credentials to agents or checks, and never merge a pull request.
- Test behaviour through the command line, as `test/workflow.test.ts` does. Run `npm run typecheck` and `npm test` before finishing. After changing `src/environments/`, check that the dev container tests ran and were not skipped.

The first two rules come from [pstack](https://github.com/cursor/plugins/tree/main/pstack), whose [principles](https://github.com/cursor/plugins/blob/main/pstack/docs/guide/08-principles.md) are a good guide for anything not covered here.
