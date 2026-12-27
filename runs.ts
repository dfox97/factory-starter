// Saves each run as one JSON file, so it survives a restart and is easy to read.
import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type RefinementQuestion = { question: string; suggestion: string };
export const claudeModels = ["", "opus", "sonnet", "haiku", "claude-opus-5-6", "claude-sonnet-5-6", "claude-haiku-5-5"] as const;
export type AgentSelection = { harness: "claude"; model: (typeof claudeModels)[number] };
export type TicketVersion = { title: string; ticket: string; savedAt: string };
export type Refinement = {
  mode?: "interview" | "direct";
  source?: string;
  questions: RefinementQuestion[];
  rounds: { questions: RefinementQuestion[]; answers: string[] }[];
  draft: string;
};

export type Run = {
  id: string;
  title: string;
  repo: string;
  ticket: string;
  /** Only `waiting` needs a person. `failed` means there is no plan to show. */
  status: "planning" | "waiting" | "approved" | "failed" | "refining" | "refinement";
  refinement?: Refinement;
  ticketHistory?: TicketVersion[];
  ticketAgent?: AgentSelection;
  planAgent?: AgentSelection;
  plan: string | null;
  /** The changes a person asked for, oldest first. */
  notes: string[];
  /** What went wrong the last time, if anything did. */
  problem: string | null;
  startedAt: string;
  /** When the latest attempt at a plan began and ended. */
  planStartedAt: string;
  planEndedAt: string | null;
  approvedAt: string | null;
  /** Null once any part of it could not be measured. */
  costUsd: number | null;
};

const folder = process.env.FACTORY_RUNS ?? join(import.meta.dirname, "runs");

export function loadRuns(): Run[] {
  mkdirSync(folder, { recursive: true });
  return readdirSync(folder)
    .filter((name) => name.endsWith(".json"))
    .map((name) => JSON.parse(readFileSync(join(folder, name), "utf8")) as Run);
}

/** Writes to a temporary file first, so a crash cannot leave half a run behind. */
export function saveRun(run: Run): void {
  const file = join(folder, `${run.id}.json`);
  writeFileSync(`${file}.tmp`, JSON.stringify(run, null, 2) + "\n");
  renameSync(`${file}.tmp`, file);
}
