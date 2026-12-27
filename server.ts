// Serves the page, and moves each run from ticket to approved plan.
import { execFile, spawn } from "node:child_process";
import { readdirSync, existsSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { randomBytes, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { ask, harnesses, type Answer } from "./agent.ts";
import { loadRuns, saveRun, type AgentSelection, type Refinement, type Run, type TicketVersion } from "./runs.ts";
import { refinementPrompt, readRefinement } from "./refinement.ts";

const HERE = import.meta.dirname;
const LONGEST_PLAN_MINUTES = 20;

/** A problem with a clear message for the person using the page. */
class Problem extends Error {}

// ---- Runs

const runs = new Map(loadRuns().map((run) => [run.id, run]));
/** The agents at work now. Not saved, because they do not survive a restart. */
const working = new Map<string, { stop: AbortController; activity: string[] }>();
const listeners = new Set<ServerResponse>();

for (const run of runs.values()) {
  if (run.refinement && !run.refinement.revision) run.refinement.revision = randomUUID();
  if (run.status === "planning") stopped(run, "The factory was closed while the plan was being written.");
  else if (run.status === "refining") stopped(run, "The factory was closed during refinement.");
}

function update(run: Run, change: Partial<Run>): void {
  Object.assign(run, change);
  saveRun(run);
  tellPages();
}

/** Goes back to the last plan if there is one, so that a failed change does not lose it. */
function stopped(run: Run, problem: string): void {
  const status = run.status === "refining" ? "refinement" : run.plan ? "waiting" : "failed";
  update(run, { status, problem, planEndedAt: now(), costUsd: null });
}

function agentSelection(value: unknown, previous?: AgentSelection): AgentSelection | undefined {
  if (value === undefined) return previous;
  const { harness, model } = value as Partial<AgentSelection> ?? {};
  if (typeof harness !== "string" || !Object.hasOwn(harnesses, harness))
    throw new Problem("Choose an available agent.");
  if (typeof model !== "string" || !harnesses[harness].accepts(model))
    throw new Problem("Choose an available model.");
  return { harness, model };
}

function remember(history: TicketVersion[], title: string, ticket: string): TicketVersion[] {
  const last = history.at(-1);
  return last?.title === title && last.ticket === ticket ? history : [...history, { title, ticket, savedAt: now() }];
}

function ticketHistory(run: Run): TicketVersion[] {
  return remember(run.ticketHistory ?? [], run.title, run.status === "refinement" ? run.refinement!.draft : run.ticket);
}

function readTicket(title: unknown, ticket: unknown) {
  if (typeof title !== "string" || !title.trim()) throw new Problem("Enter a title first.");
  if (typeof ticket !== "string" || !ticket.trim()) throw new Problem("Enter the ticket first.");
  return { title: title.trim(), ticket: ticket.trim() };
}

function newRefinement(ticket: string, mode?: Refinement["mode"]): Refinement {
  return { revision: randomUUID(), mode, source: ticket, draft: ticket, questions: [], rounds: [] };
}

async function start({ repo, ticket, title, refine, agent, planAgent }: Record<string, unknown>): Promise<Run> {
  if (typeof ticket !== "string" || !ticket.trim()) throw new Problem("Paste the ticket first.");
  if (title !== undefined && (typeof title !== "string" || !title.trim())) throw new Problem("Enter a title first.");
  const run: Run = {
    id: `${now().replace(/[-:]|\.\d+/g, "")}-${randomBytes(2).toString("hex")}`,
    title: typeof title === "string" ? title.trim() : titleOf(ticket),
    repo: await findRepo(repo),
    ticket: ticket.trim(),
    status: "planning",
    plan: null,
    notes: [],
    problem: null,
    startedAt: now(),
    planStartedAt: now(),
    planEndedAt: null,
    approvedAt: null,
    costUsd: 0,
    ticketAgent: agentSelection(agent),
    planAgent: agentSelection(planAgent),
  };
  runs.set(run.id, run);
  if (refine === true || refine === "interview" || refine === "direct")
    void refineTicket(run, { refinement: newRefinement(run.ticket, refine === "direct" ? "direct" : "interview") });
  else void plan(run);
  return run;
}

function plan(run: Run, changes: Partial<Run> = {}) {
  return workOn(run, { ...changes, status: "planning" }, "planAgent", promptFor,
    (answer) => ({ status: "waiting", plan: answer.text }));
}

function refineTicket(run: Run, changes: Partial<Run>) {
  return workOn(
    run, { ticketHistory: ticketHistory(run), ...changes, status: "refining" }, "ticketAgent", refinementPrompt,
    (answer) => {
      const refinement = run.refinement!;
      return {
        status: "refinement",
        ticketHistory: remember(run.ticketHistory ?? [], run.title, refinement.draft),
        refinement: { ...refinement, ...readRefinement(answer.text, refinement.mode), revision: randomUUID() },
      };
    },
  );
}

async function workOn(
  run: Run, changes: Partial<Run>, agent: "planAgent" | "ticketAgent",
  prompt: (run: Run) => string, finish: (answer: Answer) => Partial<Run>,
): Promise<void> {
  const stop = new AbortController();
  const timeout = AbortSignal.timeout(LONGEST_PLAN_MINUTES * 60_000);
  const work = { stop, activity: [] as string[] };
  working.set(run.id, work);
  update(run, { ...changes, problem: null, planStartedAt: now(), planEndedAt: null });
  try {
    const answer = await ask({
      folder: run.repo,
      agent: run[agent],
      prompt: prompt(run),
      signal: AbortSignal.any([stop.signal, timeout]),
      onActivity(text) {
        work.activity.push(text);
        tellPages();
      },
    });
    const costUsd = run.costUsd === null || answer.costUsd === null ? null : run.costUsd + answer.costUsd;
    update(run, { ...finish(answer), planEndedAt: now(), costUsd });
  } catch (error) {
    if (stop.signal.aborted) stopped(run, "You stopped it.");
    else if (timeout.aborted) stopped(run, `It took longer than ${LONGEST_PLAN_MINUTES} minutes, so it was stopped.`);
    else stopped(run, (error as Error).message);
  } finally {
    working.delete(run.id);
    tellPages();
  }
}

function promptFor(run: Run): string {
  const parts = [readFileSync(join(HERE, "prompts/plan.md"), "utf8"), `<ticket>\n${run.ticket}\n</ticket>`];
  const note = run.notes.at(-1);
  if (run.plan && note)
    parts.push(
      `A person read this earlier plan:\n\n<plan>\n${run.plan}\n</plan>`,
      `They replied:\n\n<reply>\n${note}\n</reply>`,
      "Return the whole plan again with their changes made. Keep the parts they did not mention, and drop the questions they have answered.",
    );
  return parts.join("\n\n");
}

/** What a person can do to a run, and the status it must have first. */
const actions: Record<string, { from: Run["status"] | Run["status"][]; apply: (run: Run, body: Record<string, unknown>) => void }> = {
  answer: {
    from: "refinement",
    apply(run, { answers, revision, agent }) {
      const refinement = run.refinement!;
      const { questions, rounds } = refinement;
      if (revision !== refinement.revision || !questions.length) throw new Problem("These questions have moved on.");
      if (!Array.isArray(answers) || answers.length !== questions.length ||
          !answers.every((answer) => typeof answer === "string" && answer.trim()))
        throw new Problem("Answer each question first.");
      void refineTicket(run, {
        ticketAgent: agentSelection(agent, run.ticketAgent),
        refinement: { ...refinement, questions: [], rounds: [...rounds, { questions, answers: answers.map((answer) => answer.trim()) }] },
      });
    },
  },
  retryRefinement: {
    from: "refinement",
    apply(run, { agent }) {
      if (!run.problem) throw new Problem("There is no failed round to retry.");
      void refineTicket(run, { ticketAgent: agentSelection(agent, run.ticketAgent) });
    },
  },
  finishRefinement: {
    from: "refinement",
    apply(run, { title, ticket, agent }) {
      const draft = readTicket(title, ticket);
      void plan(run, {
        ...draft, plan: null, approvedAt: null, notes: [],
        ticketHistory: remember(ticketHistory(run), draft.title, draft.ticket),
        planAgent: agentSelection(agent, run.planAgent),
      });
    },
  },
  reopenRefinement: {
    from: ["refinement", "waiting", "approved", "failed"],
    apply(run, { title, ticket, agent }) {
      const draft = readTicket(title, ticket);
      void refineTicket(run, {
        title: draft.title, ticketAgent: agentSelection(agent, run.ticketAgent),
        refinement: newRefinement(draft.ticket, "interview"),
      });
    },
  },
  restoreTicket: {
    from: ["refinement", "waiting", "approved", "failed"],
    apply(run, { version, title, ticket }) {
      const saved = Number.isSafeInteger(version) ? run.ticketHistory?.[version as number] : undefined;
      if (!saved) throw new Problem("This ticket version is unavailable.");
      let history = ticketHistory(run);
      if (typeof title === "string" && title.trim() && typeof ticket === "string" && ticket.trim())
        history = remember(history, title.trim(), ticket.trim());
      update(run, {
        title: saved.title, ticketHistory: history, status: "refinement", problem: null,
        refinement: newRefinement(saved.ticket),
      });
    },
  },
  approve: { from: "waiting", apply: (run) => update(run, { status: "approved", problem: null, approvedAt: now() }) },
  edit: {
    from: ["waiting", "approved", "failed"],
    apply(run, { title, ticket, agent }) {
      const draft = readTicket(title, ticket);
      if (run.ticket === draft.ticket) {
        if (run.title !== draft.title) update(run, { title: draft.title, ticketHistory: ticketHistory(run) });
        return;
      }
      void refineTicket(run, {
        title: draft.title, ticketAgent: agentSelection(agent, run.ticketAgent),
        refinement: newRefinement(draft.ticket, "direct"),
      });
    },
  },
  editPlan: {
    from: ["waiting", "approved"],
    apply(run, { plan }) {
      if (typeof plan !== "string" || !plan.trim()) throw new Problem("Enter a plan first.");
      if (plan.trim() === run.plan) return;
      update(run, { plan: plan.trim(), status: "waiting", approvedAt: null, problem: null });
    },
  },
  change: {
    from: "waiting",
    apply(run, { note, agent }) {
      if (typeof note !== "string" || !note.trim()) throw new Problem("Say what should change first.");
      void plan(run, { notes: [...run.notes, note.trim()], planAgent: agentSelection(agent, run.planAgent) });
    },
  },
  retry: { from: "failed", apply: (run, { agent }) => void plan(run, { planAgent: agentSelection(agent, run.planAgent) }) },
  stop: { from: ["planning", "refining"], apply: (run) => working.get(run.id)?.stop.abort() },
};

function titleOf(ticket: string): string {
  const line = ticket.trim().split("\n")[0]!.replace(/^#+\s*/, "");
  return line.length > 90 ? `${line.slice(0, 89).trimEnd()}…` : line;
}

function now(): string {
  return new Date().toISOString();
}

// ---- Repos

async function findRepo(path: unknown): Promise<string> {
  if (typeof path !== "string" || !path.trim()) throw new Problem("Choose a repo first.");
  const folder = resolve(path.trim().replace(/^~(?=\/|$)/, homedir()));
  if (!existsSync(folder)) throw new Problem(`There is no folder at ${folder}`);
  const { stdout } = await promisify(execFile)("git", ["-C", folder, "rev-parse", "--show-toplevel"]).catch(() => {
    throw new Problem(`${folder} is not a Git repo.`);
  });
  return stdout.trim();
}

/** Repos used before, then any that sit next to the factory's own folder. */
function suggestRepos(): string[] {
  const used = [...runs.values()].reverse().map((run) => run.repo);
  const parent = dirname(HERE);
  const nearby = readdirSync(parent)
    .map((name) => join(parent, name))
    .filter((folder) => existsSync(join(folder, ".git")));
  return [...new Set([...used, ...nearby])];
}

function configuredModel(): string | null {
  const override = process.env.FACTORY_MODEL || process.env.ANTHROPIC_MODEL || process.env.ANTHROPIC_DEFAULT_MODEL;
  if (override) return override;
  try {
    const folder = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
    const { model } = JSON.parse(readFileSync(join(folder, "settings.json"), "utf8"));
    return typeof model === "string" && model ? model : null;
  } catch {
    return null;
  }
}

// ---- Web server

const pages: Record<string, [file: string, type: string]> = {
  "/": ["index.html", "text/html"],
  "/style.css": ["style.css", "text/css"],
  "/app.js": ["app.js", "text/javascript"],
  "/claude.svg": ["claude.svg", "image/svg+xml"],
};

function state(): string {
  const list = [...runs.values()].sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  return JSON.stringify(list.map((run) => ({ ...run, activity: working.get(run.id)?.activity.slice(-6) ?? [] })));
}

function tellPages(): void {
  for (const page of listeners) page.write(`data: ${state()}\n\n`);
}

/** Other websites open in the same browser must not be able to read this or start work. */
function isFromThisPage(request: IncomingMessage): boolean {
  const { port } = server.address() as AddressInfo;
  const { host, origin } = request.headers;
  if (host !== `localhost:${port}` && host !== `127.0.0.1:${port}`) return false;
  return request.method === "GET" || origin === `http://${host}`;
}

async function readBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  let text = "";
  for await (const chunk of request.setEncoding("utf8")) {
    text += chunk;
    if (text.length > 1_000_000) throw new Problem("That is too long. Keep it under 1 MB.");
  }
  const body = JSON.parse(text || "{}");
  return body && typeof body === "object" ? body : {};
}

async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const send = (status: number, body: object) =>
    response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
  if (!isFromThisPage(request)) return void send(403, { problem: "Open the factory's own page to use it." });

  const path = new URL(request.url ?? "/", "http://localhost").pathname;
  const page = pages[path];
  if (request.method === "GET" && page) {
    const headers = { "content-type": `${page[1]}; charset=utf-8`, "content-security-policy": "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'" };
    return void response.writeHead(200, headers).end(readFileSync(join(HERE, "ui", page[0])));
  }
  if (request.method === "GET" && path === "/api/repos") return void send(200, suggestRepos());
  if (request.method === "GET" && path === "/api/model") return void send(200, {
    model: configuredModel(),
    harnesses: Object.entries(harnesses).map(([id, { label, icon }]) => ({ id, label, icon })),
  });
  const [, lookup, id] = path.match(/^\/api\/(models|usage)\/([a-z0-9-]+)$/) ?? [];
  if (request.method === "GET" && id && Object.hasOwn(harnesses, id)) {
    const site = request.headers["sec-fetch-site"];
    if ((site && site !== "same-origin") || (request.headers.origin && request.headers.origin !== `http://${request.headers.host}`))
      return void send(403, { problem: "Open the factory's own page to use it." });
    const harness = harnesses[id as AgentSelection["harness"]];
    response.setHeader("Cache-Control", "no-store");
    try {
      return void send(200, lookup === "models" ? { models: await harness.models() } : await harness.usage());
    } catch {
      return void send(503, { problem: `Could not load ${harness.label} ${lookup}. Check the installation and sign-in.` });
    }
  }
  if (request.method === "GET" && path === "/api/events") {
    response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
    response.write(`data: ${state()}\n\n`);
    listeners.add(response);
    return void request.on("close", () => listeners.delete(response));
  }
  if (request.method === "POST") {
    const body = await readBody(request);
    if (path === "/api/runs") {
      const run = await start(body);
      return void send(201, { id: run.id });
    }
    const [, id = "", name = ""] = path.match(/^\/api\/runs\/([\w-]+)\/(\w+)$/) ?? [];
    const run = runs.get(id);
    const action = Object.hasOwn(actions, name) ? actions[name] : undefined;
    if (run && action) {
      if (![action.from].flat().includes(run.status)) throw new Problem("This run has moved on since you opened it.");
      action.apply(run, body);
      return void send(200, {});
    }
  }
  send(404, { problem: "There is nothing here." });
}

const server = createServer((request, response) => {
  handle(request, response).catch((error: Error) => {
    const expected = error instanceof Problem || error instanceof SyntaxError;
    if (!expected) console.error(error);
    response.writeHead(expected ? 400 : 500, { "content-type": "application/json" });
    response.end(JSON.stringify({ problem: expected ? error.message : "Something went wrong. See the terminal." }));
  });
});

const port = Number(process.env.PORT ?? 4400);
server.on("error", (error: NodeJS.ErrnoException) => {
  const inUse = error.code === "EADDRINUSE";
  console.error(inUse ? `Port ${port} is in use. Is the factory already running? Or choose another: PORT=4401 npm start` : error);
  process.exit(1);
});
// 127.0.0.1 means that only this machine can reach it.
server.listen(port, "127.0.0.1", () => {
  const url = `http://localhost:${(server.address() as AddressInfo).port}`;
  console.log(`The factory is running at ${url}\nPress Ctrl+C to stop it.`);
  const opener = { darwin: "open", win32: "explorer" }[process.platform as string] ?? "xdg-open";
  if (process.stdout.isTTY) spawn(opener, [url], { stdio: "ignore", detached: true }).on("error", () => {}).unref();
});

for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.on(signal, () => {
    for (const { stop } of working.values()) stop.abort();
    process.exit();
  });
