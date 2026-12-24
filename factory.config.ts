import type { Config } from "./src/config.ts";

/** Secrets never go in this file. GitHub reads its token from GITHUB_TOKEN. */
export default {
  dataDir: "~/.factory-starter",
  stages: "stages",

  agent: { use: "claude", model: "opus", allow: ["Bash(npm *)"] },

  tracker: { use: "file", path: "tickets" },

  // Works on this repository, so you can try it straight away. For a real one:
  // codeHost: { use: "github", repository: "owner/name" },
  codeHost: { use: "local", repository: "." },

  // Runs agents and checks directly on this machine. To use the repository's dev container instead:
  // runIn: { use: "devcontainer" },
  runIn: { use: "host" },

  checks: ["npm ci", "npm run typecheck", "npm test"],
  timeoutMinutes: 60,

  workflows: {
    feature: [
      { stage: "plan", approval: true },
      { stage: "implement" },
      { stage: "check", fixWith: "implement", maxFixes: 2 },
      { stage: "draft-pr" },
    ],
  },
} satisfies Config;
