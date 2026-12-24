import { join } from "node:path";
import { parseArgs } from "node:util";
import { loadConfig } from "./config.ts";
import { doctor } from "./doctor.ts";
import { currentStep, Engine, words } from "./engine.ts";
import { Store, type Run } from "./store.ts";
import { Problem } from "./types.ts";

const HELP = `Usage: ./factory <command>

  doctor                       Check that everything is set up
  start <ticket>               Start a run            --workflow <name>
  list                         List runs
  show <run>                   Show a run, its latest document and what to do next

When a run is waiting for you:
  approve <run>                Accept the stage and carry on
  retry <run>                  Run the stage again    --note "what to change"
                               After failed checks, a note goes to the agent;
                               without one, only the checks run again
  rollback <run>               Undo the stage's code changes and start it afresh
                               --to <stage>  --note "what to do differently"
  cancel <run>                 Stop for good, keeping the files

After a crash or Ctrl+C:
  resume [run]                 Carry on, or with no run named, carry on with every unfinished run

<run> can be a run ID or a ticket key. Use --config <file> for other settings.`;

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      config: { type: "string", default: join(import.meta.dirname, "..", "factory.config.ts") },
      workflow: { type: "string" },
      note: { type: "string" },
      to: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  const [command, target] = positionals;
  if (!command || values.help || command === "help") {
    console.log(HELP);
    return command || values.help ? 0 : 1;
  }
  const loaded = await loadConfig(values.config);
  if (command === "doctor") {
    const checks = await doctor(loaded);
    for (const { name, ok, detail } of checks) console.log(`${ok ? "ok  " : "FAIL"}  ${name.padEnd(13)} ${detail}`);
    return checks.every((c) => c.ok) ? 0 : 1;
  }

  const store = new Store(loaded.context.dataDir);
  const engine = new Engine(loaded, store, (message) => console.log(`  ${message}`));
  const need = () => {
    if (!target) throw new Problem(`Which one? Usage: ./factory ${command} <${command === "start" ? "ticket" : "run"}>`);
    return target;
  };
  /** Runs work that Ctrl+C should pause cleanly. A second Ctrl+C quits at once. */
  const working = async (run: Promise<Run>) => {
    const interrupt = () => {
      console.log("\n  Pausing. Press Ctrl+C again to quit at once.");
      for (const { id } of store.runs().filter((r) => store.owner(r.id)?.pid === process.pid)) void engine.pause(id);
    };
    process.once("SIGINT", interrupt);
    process.once("SIGTERM", interrupt);
    try {
      return report(engine, await run);
    } finally {
      process.off("SIGINT", interrupt);
      process.off("SIGTERM", interrupt);
    }
  };

  switch (command) {
    case "start":
      return working(engine.start(need(), values.workflow));
    case "approve":
      return working(engine.approve(need()));
    case "retry":
      return working(engine.retry(need(), values.note));
    case "rollback":
      return working(engine.rollback(need(), values.to, values.note));
    case "resume": {
      if (target) return working(engine.resume(target));
      const stopped = store.runs().filter((run) => run.status === "running" && !store.owner(run.id));
      if (!stopped.length) console.log("Nothing to resume.");
      let code = 0;
      for (const run of stopped) code = Math.max(code, await working(engine.resume(run.id)));
      return code;
    }
    case "cancel":
      console.log(`${(await engine.cancel(need())).id} is cancelled.`);
      return 0;
    case "list":
      for (const run of store.runs())
        console.log(`${run.id.padEnd(20)} ${words(run.status).padEnd(18)} ${run.ticket.title}`);
      return 0;
    case "show":
      return show(engine, store.run(need()));
    default:
      throw new Problem(`Unknown command "${command}".\n\n${HELP}`);
  }
}

function show(engine: Engine, run: Run): number {
  const steps = engine.store.steps(run.id);
  console.log(`${run.id}  ${run.ticket.key}: ${run.ticket.title}\n`);
  for (const step of steps) {
    const session = step.session_id ? `  session ${step.session_id}` : "";
    console.log(`  ${step.stage.padEnd(12)} ${words(step.status).padEnd(18)}${session}`);
  }
  console.log("\nHistory");
  for (const entry of engine.store.history(run.id)) {
    const [first = "", ...more] = entry.body.split("\n");
    console.log(`  ${entry.at.slice(0, 16).replace("T", " ")}  ${(entry.stage ?? "").padEnd(10)} ${first}${more.length ? " ..." : ""}`);
  }
  console.log("");
  report(engine, run);
  return 0;
}

/** Says where a run has got to and what the person can do about it. */
function report(engine: Engine, run: Run): number {
  const step = currentStep(engine.store.steps(run.id));
  const files = engine.workspace(run.id).files;
  switch (run.status) {
    case "awaiting_approval":
      console.log(`${step?.output ?? ""}\n\n${"-".repeat(60)}\n${run.id} is waiting for your approval of: ${step?.stage}\n`);
      console.log(`  ./factory approve ${run.id}\n  ./factory retry ${run.id} --note "what to change"\n  ./factory cancel ${run.id}`);
      return 0;
    case "needs_attention":
      console.log(`${run.id} needs you${step ? ` at: ${step.stage}` : ""}\n\n${run.problem}\n\nFiles: ${files}`);
      if (step?.attempt) console.log(`Log:   ${engine.logPath(step)}`);
      console.log(`\n  ./factory retry ${run.id} --note "guidance"\n  ./factory rollback ${run.id}\n  ./factory cancel ${run.id}`);
      return 1;
    case "completed":
      console.log(`${run.id} is finished.${run.url ? ` Draft: ${run.url}` : ""}`);
      return 0;
    case "cancelled":
      console.log(`${run.id} is cancelled. Files: ${files}`);
      return 0;
    case "running": {
      const owner = engine.store.owner(run.id);
      const busy = owner && owner.pid !== process.pid;
      console.log(busy ? `${run.id} is working (process ${owner.pid}).` : `${run.id} is paused. Carry on with: ./factory resume ${run.id}`);
      return 0;
    }
  }
}

try {
  process.exitCode = await main();
} catch (error) {
  const expected = error instanceof Problem || (error as { code?: string }).code?.startsWith("ERR_PARSE_ARGS");
  console.error(expected ? (error as Error).message : error);
  process.exitCode = 1;
}
