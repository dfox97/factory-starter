import { safeEnv } from "../process.ts";
import type { Environment } from "../types.ts";

/** Runs agents and checks directly on this machine, as you. There is no isolation. */
export function host(): Environment {
  return {
    onThisMachine: true,
    doctor: async () => [],
    start: async () => {},
    command: (_place, { env, ...program }) => ({ ...program, env: safeEnv(env) }),
    stop: async () => {}, // The engine has already stopped the program and its process group.
    remove: async () => {},
  };
}
