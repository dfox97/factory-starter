import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  createAgent, createCodeHost, createEnvironment, createTracker, isBuiltIn, stageAgent, type Loaded,
} from "./config.ts"; // prettier-ignore
import type { AgentChoice } from "./adapters.ts";
import { Workspace } from "./git.ts";
import { launch, stop, waitForExit, type ProcessRef } from "./process.ts";
import { loadStage, newPrompt, resumePrompt } from "./stages.ts";
import { Store, type Run, type Step } from "./store.ts";
import { Problem, type AgentReport, type Command, type Environment, type Place, type Program } from "./types.ts";

/** Ends the current pass because the run was cancelled or paused, not because something failed. */
class Halted extends Error {}

const FAILURE_FOR_AGENT = 8_000;
const FAILURE_FOR_PEOPLE = 2_000;

export class Engine {
  readonly store: Store;
  private readonly loaded: Loaded;
  private readonly environment: Environment;
  private readonly say: (message: string) => void;
  private pausing = false;

  constructor(loaded: Loaded, store: Store, say: (message: string) => void) {
    this.loaded = loaded;
    this.environment = createEnvironment(loaded.config.runIn);
    this.store = store;
    this.say = say;
  }

  // Commands

  async start(key: string, workflowName?: string): Promise<Run> {
    // The key becomes part of file paths and branch names.
    if (!/^[A-Za-z0-9][\w-]*$/.test(key)) throw new Problem(`"${key}" is not a valid ticket key.`);
    const { config, context } = this.loaded;
    const workflow = workflowName ?? Object.keys(config.workflows)[0]!;
    const stages = Object.hasOwn(config.workflows, workflow) ? config.workflows[workflow] : undefined;
    if (!stages) throw new Problem(`No workflow "${workflow}". Choose from: ${Object.keys(config.workflows).join(", ")}.`);
    const ticket = await createTracker(config.tracker, context).ticket(key);
    const id = `${key.toLowerCase()}-${randomBytes(3).toString("hex")}`;
    this.store.createRun(
      { id, ticket, workflow, branch: `factory/${id}` },
      stages.map((step) => ({
        stage: step.stage,
        settings: {
          approval: step.approval ?? false,
          checks: config.checks,
          maxFixes: step.maxFixes ?? 2,
          ...(step.fixWith ? { fixWith: step.fixWith } : {}),
          ...(isBuiltIn(step.stage) ? {} : { agent: stageAgent(config.agent, step.agent) }),
        },
      })),
    );
    this.say(`Started run ${id}: ${ticket.title}`);
    return this.advance(id);
  }

  /** Carries on with a run after a crash or a pause. */
  async resume(id: string): Promise<Run> {
    const run = this.store.run(id);
    if (run.status !== "running") throw new Problem(`${run.id} is ${words(run.status)}, so there is nothing to resume.`);
    return this.advance(run.id);
  }

  async approve(id: string): Promise<Run> {
    return this.change(id, ["awaiting_approval"], (run, step) => {
      this.store.updateStep(step, { status: "done" });
      this.store.record(run, "decision", "Approved", step);
    });
  }

  /**
   * Runs the current stage again in the same session, keeping the files as they are. After failed
   * checks, a note goes to the agent that fixes them. Without one, only the checks run again.
   */
  async retry(id: string, note?: string): Promise<Run> {
    return this.change(id, ["awaiting_approval", "needs_attention"], (run, step) => {
      if (run.status === "awaiting_approval" && !note)
        throw new Problem("Say what to change, for example: --note \"Use the existing helper\"");
      this.store.record(run, "decision", `Retry${note ? `: ${note}` : ""}`, step);
      const fixer = note ? this.fixer(step) : undefined;
      if (fixer) {
        const guidance = [note, step.note].filter(Boolean).join("\n\n");
        this.store.updateStep(fixer, { status: "pending", interruptions: 0, note: guidance });
        this.store.updateStep(step, { status: "pending", fixes: 0, note: null });
      } else {
        this.store.updateStep(step, { status: "pending", interruptions: 0, fixes: 0, note: note ?? null });
      }
    });
  }

  /** Puts the code back to how it was before a stage, then runs that stage from scratch. */
  async rollback(id: string, toStage?: string, note?: string): Promise<Run> {
    const run = this.store.run(id);
    if (!["awaiting_approval", "needs_attention"].includes(run.status))
      throw new Problem(`${run.id} is ${words(run.status)}. Only a run that is waiting for you can be rolled back.`);
    this.store.claim(run.id);
    try {
      const steps = this.store.steps(run.id);
      const current = currentStep(steps);
      const target = toStage ? steps.find((s) => s.stage === toStage) : current;
      if (!target || !current || target.position > current.position)
        throw new Problem(`"${toStage}" is not a stage this run has reached.`);
      if (run.base) {
        const checkpoint = steps.findLast((s) => s.position < target.position && s.commit_id)?.commit_id ?? run.base;
        await this.workspace(run.id).rollBack(checkpoint);
      }
      this.store.transaction(() => {
        for (const step of steps.slice(target.position))
          this.store.updateStep(step, {
            status: "pending", session_id: null, pid: null, output: null, commit_id: null,
            interruptions: 0, fixes: 0, note: step === target ? (note ?? null) : null,
          }); // prettier-ignore
        this.store.updateRun(run.id, { status: "running", problem: null });
        this.store.record(run, "decision", `Rolled back to before ${target.stage}${note ? `: ${note}` : ""}`, target);
      });
    } finally {
      this.store.release(run.id);
    }
    return this.advance(run.id);
  }

  /** Works from another terminal too: the process running the stage notices and stops. */
  async cancel(id: string): Promise<Run> {
    const run = this.store.run(id);
    this.store.transaction(() => {
      const { status } = this.store.run(run.id);
      if (status === "completed" || status === "cancelled") throw new Problem(`${run.id} is already ${status}.`);
      this.store.updateRun(run.id, { status: "cancelled", problem: null });
      this.store.record(run, "decision", "Cancelled");
    });
    const running = this.store.steps(run.id).find((s) => s.status === "running");
    const process = running && processOf(running);
    if (process) await stop(process);
    await this.tidy(run);
    return this.store.run(run.id);
  }

  /** Stops the running agent but keeps its session, so `resume` carries on from here. */
  async pause(id: string): Promise<void> {
    this.pausing = true;
    const running = this.store.steps(id).find((s) => s.status === "running");
    const process = running && processOf(running);
    if (process) await stop(process);
  }

  private async change(id: string, allowed: Run["status"][], apply: (run: Run, step: Step) => void): Promise<Run> {
    const found = this.store.run(id);
    this.store.claim(found.id);
    try {
      this.store.transaction(() => {
        const run = this.store.run(found.id);
        if (!allowed.includes(run.status)) throw new Problem(`${run.id} is ${words(run.status)}, so that is not possible.`);
        apply(run, currentStep(this.store.steps(run.id))!);
        this.store.updateRun(run.id, { status: "running", problem: null });
      });
    } finally {
      this.store.release(found.id);
    }
    return this.advance(found.id);
  }

  // The loop

  /** Works through the stages until the run finishes or needs a person. */
  private async advance(id: string): Promise<Run> {
    this.store.claim(id);
    try {
      for (;;) {
        const run = this.store.run(id);
        if (run.status !== "running") return run;
        const step = currentStep(this.store.steps(id));
        try {
          if (this.pausing) throw new Halted();
          if (!run.base) await this.prepare(run);
          else if (!step) this.store.updateRun(id, { status: "completed" });
          else if (step.stage === "check") await this.check(run, step);
          else if (step.stage === "draft-pr") await this.deliver(run, step);
          else await this.runAgent(run, step);
        } catch (error) {
          // Ctrl+C also reaches short commands such as Git, so their failing is part of pausing.
          if (error instanceof Halted || (this.pausing && error instanceof Problem)) {
            if (this.pausing && step?.status === "running") this.store.updateStep(step, { status: "pending", pid: null });
            return this.store.run(id);
          }
          if (!(error instanceof Problem)) throw error;
          this.park(run, step, error.message);
        }
      }
    } finally {
      const run = this.store.run(id);
      if (run.status === "completed" || run.status === "cancelled") await this.tidy(run);
      this.store.release(id);
    }
  }

  private async prepare(run: Run): Promise<void> {
    this.say("Copying the code");
    const { config, context } = this.loaded;
    const remote = createCodeHost(config.codeHost, context).remote();
    const workspace = this.workspace(run.id);
    await this.environment.remove(this.place(run.id)); // Left over if this was interrupted before.
    const base = await workspace.prepare(remote, run.branch);
    if (!this.environment.onThisMachine) this.say("Preparing the environment. The first time can take a few minutes");
    await this.environment.start(this.place(run.id));
    await workspace.restore(base); // Its setup may have changed files.
    this.store.updateRun(run.id, { base });
  }

  private async runAgent(run: Run, step: Step): Promise<void> {
    const stage = loadStage(this.loaded.stagesDir, step.stage);
    const agent = createAgent(step.settings.agent as AgentChoice, this.loaded.context);
    const workspace = this.workspace(run.id);

    const begin = async () => {
      const resume = step.session_id !== null;
      const sessionId = step.session_id ?? randomUUID();
      const documents = new Map([["ticket", `${run.ticket.key}: ${run.ticket.title}\n\n${run.ticket.body}`]]);
      for (const earlier of this.store.steps(run.id).slice(0, step.position))
        if (!isBuiltIn(earlier.stage))
          documents.set(loadStage(this.loaded.stagesDir, earlier.stage).output, earlier.output ?? "");
      this.say(`${resume ? "Resuming" : "Starting"} ${step.stage}`);
      await this.launch(run, step, sessionId, {
        ...agent.command({ sessionId, resume, access: stage.access }),
        env: agent.env,
        input: resume ? resumePrompt(step.note) : newPrompt(this.loaded.stagesDir, stage, documents, step.note),
      });
    };

    // A stage already marked running was left behind by a crash. Its agent may even have finished.
    if (step.status !== "running") await begin();
    let report: AgentReport;
    let replaced = false;
    for (;;) {
      await this.settle(run, step);
      report = agent.parse(this.readLog(step));
      if (report.sessionId && report.sessionId !== step.session_id)
        this.store.updateStep(step, { session_id: report.sessionId });
      if (report.result) break;
      if (report.sessionMissing && !replaced) {
        replaced = true;
        this.store.updateStep(step, { session_id: null });
      } else if (step.interruptions > 0) {
        throw new Problem(`The agent stopped twice without finishing. ${report.error ?? ""}`.trim());
      } else {
        this.store.updateStep(step, { interruptions: step.interruptions + 1 });
        this.say(`The agent stopped without finishing. ${report.error ?? ""}`.trim());
      }
      await begin();
    }

    const { result } = report;
    if (stage.access === "read") await workspace.restore(await workspace.head());
    if (result.outcome === "blocked") {
      this.whileRunning(run, () => this.store.record(run, "summary", result.summary, step));
      throw new Problem(`The agent is blocked: ${result.output}`);
    }
    const commit = await workspace.checkpoint(`${step.stage} (attempt ${step.attempt})`);
    this.whileRunning(run, () => {
      this.store.record(run, "summary", result.summary, step);
      this.finish(run, step, { output: result.output, commit_id: commit });
    });
  }

  private async check(run: Run, step: Step): Promise<void> {
    const workspace = this.workspace(run.id);
    const { checks } = step.settings;
    const exitFile = () => `${this.logPath(step)}.exit`;
    const begin = async () => {
      // Whatever is checked is exactly what gets delivered, including edits a person made by hand.
      const commit = await workspace.checkpoint("Before checks");
      await workspace.removeIgnored();
      this.store.updateStep(step, { commit_id: commit });
      const script = checks.map((c) => `echo ${quote(`$ ${c}`)} && (\n${c}\n)`).join(" && ");
      this.say(`Running checks: ${checks.join(", ")}`);
      await this.launch(run, step, null, { file: "sh", args: ["-c", script], env: [], input: "" }, (command) => ({
        ...command,
        file: "sh",
        // Waits to be told to go, so it cannot run unseen, and saves the result where a restart can find it.
        args: ["-c", 'read -r go || exit 1; "$@"; echo $? > "$0"', exitFile(), command.file, ...command.args],
        input: `go\n${command.input}`,
      }));
    };
    // However the checks end, drop files they changed or left behind.
    const settle = () => this.settle(run, step).finally(() => workspace.restore(step.commit_id!));
    const exitCode = () => (existsSync(exitFile()) ? readFileSync(exitFile(), "utf8").trim() : undefined);

    if (step.status !== "running") await begin();
    await settle();
    if (exitCode() === undefined) {
      await begin(); // Interrupted. Checks are safe to run again.
      await settle();
    }

    if (exitCode() === "0") {
      this.whileRunning(run, () => {
        this.store.record(run, "summary", `Checks passed: ${checks.join(", ")}`, step);
        this.finish(run, step, {});
      });
      return;
    }
    const log = this.readLog(step).trim();
    const fixer = this.fixer(step);
    const forAgent = `The checks failed. Fix the cause without weakening the checks. The end of their output:\n\n${log.slice(-FAILURE_FOR_AGENT)}`;
    this.whileRunning(run, () => {
      this.store.updateStep(step, { note: forAgent });
      if (!fixer || step.fixes >= step.settings.maxFixes) return;
      this.store.record(run, "problem", `Checks failed, sent back to ${fixer.stage}:\n${log.slice(-FAILURE_FOR_PEOPLE)}`, step);
      this.store.updateStep(step, { status: "pending", fixes: step.fixes + 1 });
      this.store.updateStep(fixer, { status: "pending", interruptions: 0, note: forAgent });
      this.say(`Checks failed. Sending them back to ${fixer.stage} (${step.fixes} of ${step.settings.maxFixes})`);
    });
    if (step.status !== "pending") throw new Problem(`Checks failed:\n${log.slice(-FAILURE_FOR_PEOPLE)}`);
  }

  private async deliver(run: Run, step: Step): Promise<void> {
    const { config, context } = this.loaded;
    const host = createCodeHost(config.codeHost, context);
    const workspace = this.workspace(run.id);
    const steps = this.store.steps(run.id);
    const checks = steps[step.position - 1]!;
    const checked = checks.commit_id!;
    if (await workspace.sameFiles(run.base!, checked)) throw new Problem("Nothing changed, so there is nothing to deliver.");

    const title = `${run.ticket.key}: ${run.ticket.title}`;
    if (!step.commit_id) {
      // Saved before pushing, so a retry pushes the same commit rather than a second version.
      const commit = await workspace.squash(run.base!, checked, `${title}\n\nFactory run ${run.id}`);
      this.whileRunning(run, () => this.store.updateStep(step, { commit_id: commit }));
    }
    this.say("Opening a draft pull request");
    this.whileRunning(run, () => {});
    await workspace.push(host.remote(), step.commit_id!, run.branch);
    const changes = steps.findLast((s) => s.position < step.position && !isBuiltIn(s.stage))?.output ?? "";
    const { url } = await host.openDraft({ branch: run.branch, title, body: describeChange(run, changes, checks.settings.checks) });
    this.whileRunning(run, () => {
      this.store.updateRun(run.id, { url });
      this.store.record(run, "summary", `Draft pull request: ${url}`, step);
      this.finish(run, step, {});
    });
  }

  // Helpers

  private finish(run: Run, step: Step, change: { output?: string; commit_id?: string }): void {
    const waiting = step.settings.approval;
    this.store.updateStep(step, { ...change, status: waiting ? "awaiting_approval" : "done", pid: null, note: null, interruptions: 0 });
    if (waiting) this.store.updateRun(run.id, { status: "awaiting_approval" });
  }

  private park(run: Run, step: Step | undefined, problem: string): void {
    this.store.transaction(() => {
      if (this.store.run(run.id).status !== "running") return;
      if (step) this.store.updateStep(step, { status: "failed", pid: null });
      this.store.updateRun(run.id, { status: "needs_attention", problem });
      this.store.record(run, "problem", problem, step);
    });
  }

  /** Saves results only if the run has not been cancelled in the meantime. */
  private whileRunning(run: Run, save: () => void): void {
    this.store.transaction(() => {
      if (this.store.run(run.id).status !== "running") throw new Halted();
      save();
    });
  }

  private async launch(
    run: Run,
    step: Step,
    sessionId: string | null,
    program: Program,
    wrap: (command: Command) => Command = (command) => command,
  ): Promise<void> {
    const place = this.place(run.id);
    await this.environment.start(place);
    if (this.pausing) throw new Halted();
    this.whileRunning(run, () => {
      this.store.updateStep(step, {
        status: "running", session_id: sessionId, pid: null, pid_started: null,
        attempt: step.attempt + 1, started_at: Date.now(),
      }); // prettier-ignore
      this.store.record(run, "started", `Attempt ${step.attempt}`, step);
    });
    const log = this.logPath(step);
    mkdirSync(join(log, ".."), { recursive: true, mode: 0o700 });
    rmSync(`${log}.exit`, { force: true });
    const command = wrap(this.environment.command(place, program));
    await launch({ ...command, cwd: place.files }, log, ({ pid, started }) =>
      this.store.updateStep(step, { pid, pid_started: started }),
    );
  }

  /** Waits until everything the step started is confirmed dead, so a session never has two agents. */
  private async settle(run: Run, step: Step): Promise<void> {
    const process = processOf(step);
    const limit = this.loaded.config.timeoutMinutes;
    const late = process && (await waitForExit(process, step.started_at! + limit * 60_000)) === "timeout";
    if (late) await stop(process);
    await this.environment.stop(this.place(run.id));
    if (late) throw new Problem(`${step.stage} ran for more than ${limit} minutes and was stopped.`);
    if (this.pausing || this.store.run(run.id).status !== "running") throw new Halted();
  }

  /** The earlier stage that fixes this one's failures, if there is one. */
  private fixer(step: Step): Step | undefined {
    const { fixWith } = step.settings;
    return fixWith ? this.store.steps(step.run_id).find((s) => s.stage === fixWith) : undefined;
  }

  /** The run is over either way, so a failure here is only worth mentioning. */
  private async tidy(run: Run): Promise<void> {
    await this.environment.remove(this.place(run.id)).catch((error: Error) => this.say(`Could not clean up. ${error.message}`));
  }

  private place(runId: string): Place {
    return { id: runId, files: this.workspace(runId).files };
  }

  directory(runId: string): string {
    return join(this.loaded.context.dataDir, "runs", runId);
  }

  workspace(runId: string): Workspace {
    return new Workspace(this.directory(runId));
  }

  logPath(step: Step): string {
    return join(this.directory(step.run_id), "logs", `${step.position + 1}-${step.stage}-${step.attempt}.log`);
  }

  private readLog(step: Step): string {
    return existsSync(this.logPath(step)) ? readFileSync(this.logPath(step), "utf8") : "";
  }
}

export function currentStep(steps: Step[]): Step | undefined {
  return steps.find((step) => step.status !== "done");
}

export function words(status: string): string {
  return status.replaceAll("_", " ");
}

function processOf(step: Step): ProcessRef | undefined {
  return step.pid && step.pid_started ? { pid: step.pid, started: step.pid_started } : undefined;
}

function quote(text: string): string {
  return `'${text.replaceAll("'", `'\\''`)}'`;
}

function describeChange(run: Run, changes: string, checks: string[]): string {
  const ticket = run.ticket.url ? `[${run.ticket.key}](${run.ticket.url})` : run.ticket.key;
  return [
    changes,
    `**Ticket:** ${ticket}`,
    `**Checks passed:** ${checks.map((c) => `\`${c}\``).join(", ")}`,
    `Written by an agent in factory run \`${run.id}\`. Please review it like any other change.`,
  ].join("\n\n");
}
