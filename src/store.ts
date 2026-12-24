import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isAlive, self, type ProcessRef } from "./process.ts";
import { Problem, type Ticket } from "./types.ts";

/** All SQL lives here, so another database only means replacing this file. */

export type RunStatus = "running" | "awaiting_approval" | "needs_attention" | "completed" | "cancelled";
export type StepStatus = "pending" | "running" | "awaiting_approval" | "done" | "failed";

export type Run = {
  id: string;
  ticket: Ticket;
  workflow: string;
  branch: string;
  status: RunStatus;
  base: string | null;
  problem: string | null;
  url: string | null;
  created_at: string;
  updated_at: string;
};

/** A step's settings are copied from the config when a run starts, so later edits don't affect it. */
export type Step = {
  run_id: string;
  position: number;
  stage: string;
  settings: { approval: boolean; agent?: unknown; checks: string[]; fixWith?: string; maxFixes: number };
  status: StepStatus;
  /** Saved before the agent starts, so it can always be resumed. */
  session_id: string | null;
  pid: number | null;
  pid_started: string | null;
  attempt: number;
  started_at: number | null;
  /** Guidance for the next attempt: a person's note, or the output of failed checks. */
  note: string | null;
  output: string | null;
  commit_id: string | null;
  interruptions: number;
  fixes: number;
};

export type HistoryType = "started" | "summary" | "problem" | "decision";
export type HistoryEntry = {
  at: string;
  run_id: string;
  ticket_key: string;
  stage: string | null;
  session_id: string | null;
  type: HistoryType;
  body: string;
};

const SCHEMA_VERSION = 1;
const SCHEMA = `
  create table runs (
    id text primary key, ticket_key text not null, ticket text not null, workflow text not null,
    branch text not null, status text not null, base text, problem text, url text,
    owner_pid integer, owner_started text, created_at text not null, updated_at text not null
  );
  create table steps (
    run_id text not null references runs(id), position integer not null, stage text not null,
    settings text not null, status text not null default 'pending', session_id text,
    pid integer, pid_started text, attempt integer not null default 0, started_at integer,
    note text, output text, commit_id text,
    interruptions integer not null default 0, fixes integer not null default 0,
    primary key (run_id, position)
  );
  -- Append only. One summary per finished stage, ready for full-text search later.
  create table history (
    id integer primary key, at text not null, run_id text not null references runs(id),
    ticket_key text not null, stage text, session_id text, type text not null, body text not null
  );
  create index history_run on history(run_id);
`;

type Row = Record<string, string | number | null>;

export class Store {
  private readonly db: DatabaseSync;

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(join(dataDir, "factory.db"), { timeout: 5_000 });
    this.db.exec("pragma journal_mode = wal; pragma foreign_keys = on;");
    this.transaction(() => {
      const version = (this.db.prepare("pragma user_version").get() as { user_version: number }).user_version;
      if (version > SCHEMA_VERSION) throw new Problem("This database was written by a newer version of the factory.");
      if (version === 0) this.db.exec(`${SCHEMA} pragma user_version = ${SCHEMA_VERSION};`);
    });
  }

  close(): void {
    this.db.close();
  }

  transaction<T>(work: () => T): T {
    this.db.exec("begin immediate");
    try {
      const value = work();
      this.db.exec("commit");
      return value;
    } catch (error) {
      this.db.exec("rollback");
      throw error;
    }
  }

  /** Only one unfinished run per ticket. */
  createRun(run: Pick<Run, "id" | "ticket" | "workflow" | "branch">, steps: Pick<Step, "stage" | "settings">[]): void {
    this.transaction(() => {
      const open = this.db
        .prepare("select id from runs where ticket_key = ? and status not in ('completed', 'cancelled')")
        .get(run.ticket.key) as { id: string } | undefined;
      if (open) throw new Problem(`${run.ticket.key} already has an unfinished run: ${open.id}. Resume or cancel it.`);
      const now = new Date().toISOString();
      this.db
        .prepare(
          `insert into runs (id, ticket_key, ticket, workflow, branch, status, created_at, updated_at)
           values (?, ?, ?, ?, ?, 'running', ?, ?)`,
        )
        .run(run.id, run.ticket.key, JSON.stringify(run.ticket), run.workflow, run.branch, now, now);
      const insert = this.db.prepare("insert into steps (run_id, position, stage, settings) values (?, ?, ?, ?)");
      steps.forEach((step, i) => insert.run(run.id, i, step.stage, JSON.stringify(step.settings)));
    });
  }

  runs(): Run[] {
    return (this.db.prepare("select * from runs order by created_at desc").all() as Row[]).map(toRun);
  }

  /** Accepts a run ID, or a ticket key for that ticket's newest run. */
  run(idOrTicket: string): Run {
    const row = this.db
      .prepare("select * from runs where id = ?1 or ticket_key = ?1 order by id = ?1 desc, created_at desc limit 1")
      .get(idOrTicket) as Row | undefined;
    if (!row) throw new Problem(`No run found for ${idOrTicket}.`);
    return toRun(row);
  }

  steps(runId: string): Step[] {
    const rows = this.db.prepare("select * from steps where run_id = ? order by position").all(runId) as Row[];
    return rows.map((row) => ({ ...row, settings: JSON.parse(row.settings as string) }) as unknown as Step);
  }

  updateRun(id: string, change: Partial<Pick<Run, "status" | "base" | "problem" | "url">>): void {
    this.update("runs", { ...change, updated_at: new Date().toISOString() }, "id = ?", [id]);
  }

  updateStep(step: Step, change: Partial<Omit<Step, "run_id" | "position" | "stage" | "settings">>): void {
    this.update("steps", change, "run_id = ? and position = ?", [step.run_id, step.position]);
    Object.assign(step, change);
  }

  /** Column names come from the typed callers above, never from input. */
  private update(table: string, change: Row, where: string, keys: (string | number)[]): void {
    const columns = Object.keys(change);
    this.db
      .prepare(`update ${table} set ${columns.map((c) => `${c} = ?`).join(", ")} where ${where}`)
      .run(...Object.values(change), ...keys);
  }

  record(run: Run, type: HistoryType, body: string, step?: Step): void {
    this.db
      .prepare(
        `insert into history (at, run_id, ticket_key, stage, session_id, type, body) values (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        new Date().toISOString(), run.id, run.ticket.key,
        step?.stage ?? null, step?.session_id ?? null, type, body,
      ); // prettier-ignore
  }

  history(runId: string): HistoryEntry[] {
    return this.db
      .prepare("select at, run_id, ticket_key, stage, session_id, type, body from history where run_id = ? order by id")
      .all(runId) as HistoryEntry[];
  }

  /** The live factory process working on this run, if any. */
  owner(runId: string): ProcessRef | undefined {
    const row = this.db.prepare("select owner_pid, owner_started from runs where id = ?").get(runId) as Row | undefined;
    if (!row?.owner_pid) return undefined;
    const ref = { pid: row.owner_pid as number, started: row.owner_started as string };
    return isAlive(ref) ? ref : undefined;
  }

  /** Makes this process the only one working on the run. A dead owner's claim is taken over. */
  claim(runId: string): void {
    this.transaction(() => {
      const owner = this.owner(runId);
      if (owner && owner.pid !== process.pid)
        throw new Problem(`${runId} is already being worked on by process ${owner.pid}.`);
      const me = self();
      this.update("runs", { owner_pid: me.pid, owner_started: me.started }, "id = ?", [runId]);
    });
  }

  release(runId: string): void {
    this.update("runs", { owner_pid: null, owner_started: null }, "id = ? and owner_pid = ?", [runId, process.pid]);
  }
}

function toRun(row: Row): Run {
  const { ticket_key: _key, owner_pid: _pid, owner_started: _started, ticket, ...run } = row;
  return { ...run, ticket: JSON.parse(ticket as string) } as unknown as Run;
}
