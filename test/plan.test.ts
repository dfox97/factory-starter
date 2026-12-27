// Drives the real server over HTTP, with a stand-in for the coding agent.
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join, normalize } from "node:path";
import { after, before, test } from "node:test";
import type { Run } from "../runs.ts";

const dir = mkdtempSync(join(tmpdir(), "factory-"));
const repo = join(dir, "repo");
const runsFolder = join(dir, "runs");
const agent = join(dir, "agent.mjs");
let server: ChildProcess;
let url = "";

const FAKE_AGENT = `import { readFileSync, appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const say = (event) => console.log(JSON.stringify(event));
if (process.argv.includes("--input-format")) {
  for await (const line of createInterface({ input: process.stdin })) {
    const { request_id, request } = JSON.parse(line);
    const response = request.subtype === "initialize"
      ? { models: [{ value: "sonnet", displayName: "Sonnet" }] }
      : { rate_limits: { five_hour: { utilization: 100, resets_at: "2026-12-27T20:00:00Z" },
                         seven_day: { utilization: 40, resets_at: "2026-12-29T03:00:00Z" } } };
    say({ type: "control_response", response: { request_id, subtype: "success", response } });
  }
  process.exit(0);
}
const prompt = readFileSync(0, "utf8");
appendFileSync(${JSON.stringify(join(dir, "asked.jsonl"))}, JSON.stringify({ prompt, cwd: process.cwd(), args: process.argv.slice(2) }) + "\\n");
say({ type: "assistant", message: { content: [{ type: "tool_use", name: "Read", input: { file_path: process.cwd() + "/a.txt" } }] } });
if (prompt.includes("BE SLOW")) await new Promise((r) => setTimeout(r, 60_000));
if (prompt.includes("BREAK")) { console.error("the model is overloaded"); process.exit(1); }
if (prompt.startsWith("Help the person refine")) {
  const answered = prompt.includes('"answers":["Only admins"]');
  const direct = prompt.includes("Mode: direct.");
  const result = JSON.stringify({
    draft: direct ? "## Summary\\nAdd an export." : answered ? "Only admins can export." : "Add an export.",
    questions: answered || direct ? [] : [{ question: "Who can export?", suggestion: "Only admins" }],
  });
  say({ type: "result", subtype: "success", is_error: false, result, total_cost_usd: 0.25 });
  process.exit(0);
}
const changed = prompt.includes("<reply>");
say({ type: "result", subtype: "success", is_error: false, result: changed ? "## Goal\\nSecond plan" : "## Goal\\nFirst plan", ...(prompt.includes("NO COST") ? {} : { total_cost_usd: 0.25 }) });
`;

async function open(): Promise<void> {
  server = spawn(process.execPath, [join(import.meta.dirname, "../server.ts")], {
    env: { ...process.env, PORT: "0", FACTORY_RUNS: runsFolder, FACTORY_AGENT: agent },
    stdio: ["ignore", "pipe", "inherit"],
  });
  url = await new Promise((resolve) => {
    server.stdout!.on("data", (data) => {
      const found = String(data).match(/http:\/\/localhost:\d+/);
      if (found) resolve(found[0]);
    });
  });
}

async function close(signal: NodeJS.Signals): Promise<void> {
  const closed = new Promise((resolve) => server.once("exit", resolve));
  server.kill(signal);
  await closed;
}

const post = (path: string, body: object = {}, headers: Record<string, string> = { origin: url }) =>
  fetch(url + path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

const read = async (response: Response) => (await response.json()) as { id: string; problem: string };

async function start(ticket: string): Promise<string> {
  const response = await post("/api/runs", { repo, ticket });
  assert.equal(response.status, 201);
  return (await read(response)).id;
}

/** Reads what the page would be sent now. */
async function runsNow(): Promise<(Run & { activity: string[] })[]> {
  const stop = new AbortController();
  const response = await fetch(url + "/api/events", { signal: stop.signal });
  let text = "";
  for await (const chunk of response.body!.pipeThrough(new TextDecoderStream())) {
    text += chunk;
    if (text.includes("\n\n")) break;
  }
  stop.abort();
  return JSON.parse(text.split("\n\n")[0]!.replace("data: ", ""));
}

async function until(id: string, ready: (run: Run & { activity: string[] }) => boolean) {
  for (const end = Date.now() + 10_000; Date.now() < end; ) {
    const run = (await runsNow()).find((r) => r.id === id);
    if (run && ready(run)) return run;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Gave up waiting for ${id}`);
}
const reaches = (id: string, status: Run["status"]) => until(id, (run) => run.status === status);
const asked = () => readFileSync(join(dir, "asked.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));

before(async () => {
  mkdirSync(join(repo, "sub"), { recursive: true });
  execFileSync("git", ["init", "-q", repo]);
  writeFileSync(join(repo, "a.txt"), "hello\n");
  writeFileSync(agent, FAKE_AGENT);
  await open();
});
after(async () => {
  await close("SIGTERM");
  rmSync(dir, { recursive: true, force: true });
});

test("goes from a ticket, through a change, to an approved plan", async () => {
  const id = await start("# Add a thing\n\nMore detail.");
  const first = await reaches(id, "waiting");
  assert.equal(first.title, "Add a thing");
  assert.match(first.plan!, /First plan/);
  assert.equal(first.costUsd, 0.25);

  assert.equal((await post(`/api/runs/${id}/change`, { note: "Make it smaller" })).status, 200);
  const second = await until(id, (run) => run.status === "waiting" && run.plan!.includes("Second"));
  assert.deepEqual(second.notes, ["Make it smaller"]);
  assert.equal(second.costUsd, 0.5);
  const { prompt } = asked().at(-1);
  for (const part of ["More detail.", "First plan", "Make it smaller"]) assert.ok(prompt.includes(part), part);

  assert.equal((await post(`/api/runs/${id}/approve`)).status, 200);
  const saved = JSON.parse(readFileSync(join(runsFolder, `${id}.json`), "utf8"));
  assert.equal(saved.status, "approved");
  assert.ok(saved.approvedAt);
  assert.equal((await post(`/api/runs/${id}/change`, { note: "Too late" })).status, 400);
});

test("only lets the agent read inside the repo, and ignores the repo's own settings", async () => {
  await reaches(await start("Check access"), "waiting");
  const { args, cwd } = asked().at(-1);
  assert.equal(args[args.indexOf("--tools") + 1], "Read,Grep,Glob");
  assert.equal(args[args.indexOf("--setting-sources") + 1], "user");
  assert.match(args[args.indexOf("--settings") + 1], /"blockReadsOutsideWorkingDirectories":true/);
  assert.equal(cwd, repo);
});

test("refines a ticket in rounds and plans from the person's edited draft", async () => {
  const created = await post("/api/runs", { repo, title: "Export", ticket: "Add export", refine: true });
  assert.equal(created.status, 201);
  const { id } = await read(created);
  const first = await reaches(id, "refinement");
  assert.equal(first.refinement?.questions[0]?.suggestion, "Only admins");
  assert.equal(first.plan, null);
  const answer = { revision: first.refinement?.revision, answers: ["Only admins"] };
  assert.equal((await post(`/api/runs/${id}/answer`, answer)).status, 200);
  const second = await reaches(id, "refinement");
  assert.deepEqual(second.refinement?.questions, []);
  assert.equal(second.refinement?.draft, "Only admins can export.");
  assert.equal((await post(`/api/runs/${id}/finishRefinement`, {
    title: "CSV export", ticket: "Only admins can export CSV.",
  })).status, 200);
  const planned = await reaches(id, "waiting");
  assert.equal(planned.title, "CSV export");
  assert.equal(planned.ticket, "Only admins can export CSV.");
  assert.match(asked().at(-1).prompt, /<ticket>\nOnly admins can export CSV\./);
  assert.equal((await post(`/api/runs/${id}/reopenRefinement`, {
    title: planned.title, ticket: planned.ticket,
  })).status, 200);
  const reopened = await reaches(id, "refinement");
  assert.equal(reopened.refinement?.source, planned.ticket);
  assert.equal(reopened.refinement?.questions.length, 1);
  const stale = await post(`/api/runs/${id}/answer`, answer);
  assert.equal(stale.status, 400);
  assert.match((await read(stale)).problem, /questions have moved on/);
});

test("drafts a ticket without questions and waits for the planning checkpoint", async () => {
  const created = await post("/api/runs", { repo, title: "Export", ticket: "Add export", refine: "direct" });
  assert.equal(created.status, 201);
  const { id } = await read(created);
  const run = await reaches(id, "refinement");
  assert.deepEqual(run.refinement?.questions, []);
  assert.match(run.refinement!.draft, /^## Summary/);
  assert.equal(run.plan, null);
});

test("keeps restorable ticket versions and uses the selected model for each phase", async () => {
  const created = await post("/api/runs", {
    repo, title: "Export", ticket: "Original idea", refine: "direct", agent: { harness: "claude", model: "claude-opus-5-6" },
    planAgent: { harness: "claude", model: "claude-sonnet-5-6" },
  });
  const { id } = await read(created);
  const path = `/api/runs/${id}`;
  const modelUsed = () => {
    const { args } = asked().at(-1);
    return args[args.indexOf("--model") + 1];
  };
  const first = await reaches(id, "refinement");
  assert.equal(modelUsed(), "claude-opus-5-6");
  assert.equal((await post(`${path}/finishRefinement`, {
    title: "Export", ticket: first.refinement!.draft,
  })).status, 200);
  const planned = await reaches(id, "waiting");
  assert.equal(modelUsed(), "claude-sonnet-5-6");
  assert.equal((await post(`${path}/edit`, {
    title: "New export", ticket: "Revised idea", agent: { harness: "claude", model: "haiku" },
  })).status, 200);
  const revised = await reaches(id, "refinement");
  assert.equal(modelUsed(), "haiku");
  const version = revised.ticketHistory!.findIndex(({ ticket }) => ticket === "Original idea");
  assert.ok(version >= 0);
  assert.ok(revised.ticketHistory!.some(({ ticket }) => ticket === "Revised idea"));
  const requests = asked().length;
  assert.equal((await post(`${path}/restoreTicket`, { version })).status, 200);
  const restored = await until(id, (run) => run.refinement?.draft === "Original idea");
  assert.equal(restored.title, "Export");
  assert.equal(restored.ticket, planned.ticket);
  assert.equal(restored.planAgent?.model, "claude-sonnet-5-6");
  assert.equal(restored.ticketAgent?.model, "haiku");
  assert.equal(asked().length, requests);
});

test("shows what went wrong, and can try again", async () => {
  const id = await start("BREAK this");
  const run = await reaches(id, "failed");
  assert.match(run.problem!, /overloaded/);
  assert.equal(run.costUsd, null);
  const before = asked().length;
  await post(`/api/runs/${id}/retry`);
  await until(id, (r) => r.status === "failed" && asked().length > before);
});

test("keeps the last plan when a change fails", async () => {
  const id = await start("Keep my plan");
  await reaches(id, "waiting");
  await post(`/api/runs/${id}/change`, { note: "BREAK" });
  const run = await until(id, (r) => r.status === "waiting" && r.problem !== null);
  assert.match(run.plan!, /First plan/);
  assert.equal((await post(`/api/runs/${id}/approve`)).status, 200);
});

test("does not guess a cost it was not given", async () => {
  assert.equal((await reaches(await start("NO COST"), "waiting")).costUsd, null);
});

test("shows progress, and stops when asked", async () => {
  const id = await start("BE SLOW");
  await until(id, (run) => run.activity.includes("Reading a.txt"));
  await post(`/api/runs/${id}/stop`);
  assert.equal((await reaches(id, "failed")).problem, "You stopped it.");
});

test("recovers a run that was cut off when the factory was killed", async () => {
  const id = await start("BE SLOW too");
  await until(id, (run) => run.activity.length > 0);
  await close("SIGKILL");
  await open();
  const run = await reaches(id, "failed");
  assert.match(run.problem!, /factory was closed/);
  assert.ok(readdirSync(runsFolder).every((name) => name.endsWith(".json")));
});

test("explains what is missing", async () => {
  const problem = async (body: object) => {
    const response = await post("/api/runs", body);
    assert.equal(response.status, 400);
    return (await read(response)).problem;
  };
  assert.match(await problem({ repo, ticket: "  " }), /Paste the ticket/);
  assert.match(await problem({ repo: "", ticket: "x" }), /Choose a repo/);
  assert.match(await problem({ repo: join(dir, "nowhere"), ticket: "x" }), /no folder/);
  assert.match(await problem({ repo: runsFolder, ticket: "x" }), /not a Git repo/);
});

test("uses the whole repo when given a folder inside it", async () => {
  const { id } = await read(await post("/api/runs", { repo: join(repo, "sub"), ticket: "From inside" }));
  assert.equal(normalize((await reaches(id, "waiting")).repo), repo);
});

test("refuses other websites", async () => {
  assert.equal((await post("/api/runs", { repo, ticket: "x" }, { origin: "https://example.com" })).status, 403);
  assert.equal((await post("/api/runs", { repo, ticket: "x" }, {})).status, 403);
  for (const endpoint of ["models", "usage"]) {
    const response = await fetch(`${url}/api/${endpoint}/claude`, { headers: { "sec-fetch-site": "cross-site" } });
    assert.equal(response.status, 403);
  }
  const status = await new Promise((resolve, reject) => {
    const { port } = new URL(url);
    request({ port, host: "127.0.0.1", path: "/api/events", headers: { host: "example.com" } }, (r) => {
      r.resume();
      resolve(r.statusCode);
    }).on("error", reject).end();
  });
  assert.equal(status, 403);
});

test("reads account usage without sending a prompt", async () => {
  const requests = asked().length;
  const response = await fetch(`${url}/api/usage/claude`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    fiveHour: { usedPercent: 100, resetsAt: Date.parse("2026-12-27T20:00:00Z") },
    sevenDay: { usedPercent: 40, resetsAt: Date.parse("2026-12-29T03:00:00Z") },
  });
  assert.equal(asked().length, requests);
});
