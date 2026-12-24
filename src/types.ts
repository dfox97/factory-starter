/** The contracts between the engine and everything that can be swapped. */

export type Ticket = { key: string; title: string; body: string; url?: string };

/** One line of `factory doctor`. */
export type Check = { name: string; ok: boolean; detail: string };

/** Where adapters may resolve relative paths and keep files. */
export type Context = { root: string; dataDir: string };

export interface Tracker {
  doctor(): Promise<Check[]>;
  ticket(key: string): Promise<Ticket>;
}

export interface CodeHost {
  doctor(): Promise<Check[]>;
  /** `env` carries credentials to the factory's own git commands, never to an agent. */
  remote(): { url: string; env?: Record<string, string> };
  /** Must return the existing draft for this branch if there is one, so retries never duplicate it. */
  openDraft(change: { branch: string; title: string; body: string }): Promise<{ url: string }>;
}

/** `read` stages may look at the code but not change it. */
export type Access = "read" | "write";

export type AgentTask = { sessionId: string; resume: boolean; access: Access };

export type StageResult = {
  outcome: "done" | "blocked";
  /** The document handed to later stages, or what is needed if blocked. */
  output: string;
  /** Short plain text kept for later search: what was done, what failed and why, decisions. */
  summary: string;
};

export type AgentReport = {
  result?: StageResult;
  /** Set by agents that choose their own session ID instead of using the one they are given. */
  sessionId?: string;
  /** The session to resume no longer exists, so the stage needs a new one. */
  sessionMissing?: boolean;
  error?: string;
  costUsd?: number;
};

/**
 * An agent is two pure functions: how to start it, and how to read what it printed.
 * The engine owns the process, the prompt (sent on stdin), timeouts and recovery.
 */
export interface Agent {
  doctor(): Promise<Check[]>;
  command(task: AgentTask): { file: string; args: string[] };
  /** Reads everything the process printed, which may stop mid-line if it was killed. */
  parse(log: string): AgentReport;
  /** Prefixes of environment variables the agent needs. Everything else is withheld. */
  env: string[];
}

export const resultSchema = {
  type: "object",
  additionalProperties: false,
  required: ["outcome", "output", "summary"],
  properties: {
    outcome: { enum: ["done", "blocked"] },
    output: { type: "string" },
    summary: { type: "string" },
  },
};

export function asStageResult(value: unknown): StageResult | undefined {
  const v = value as StageResult | null;
  return v &&
    (v.outcome === "done" || v.outcome === "blocked") &&
    typeof v.output === "string" &&
    typeof v.summary === "string"
    ? { outcome: v.outcome, output: v.output, summary: v.summary }
    : undefined;
}

/** A problem with a clear message for the person running the factory. No stack trace needed. */
export class Problem extends Error {}
