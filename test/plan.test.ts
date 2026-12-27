// Drives the real server over HTTP, with a stand-in for the coding agent.
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { Run } from "../runs.ts";

const dir = mkdtempSync(join(tmpdir(), "factory-"));
const repo = join(dir, "repo");
const runsFolder = join(dir, "runs");
const agent = join(dir, "agent.mjs");
let server: ChildProcess;
let url = "";

const FAKE_AGENT = `#!/usr/bin/env node
import { readFileSync, appendFileSync } from "node:fs";
const prompt = readFileSync(0, "utf8");
appendFileSync(${JSON.stringify(join(dir, "asked.jsonl"))}, JSON.stringify({ prompt, cwd: process.cwd(), args: process.argv.slice(2) }) + "\\n");
const say = (event) => console.log(JSON.stringify(event));
say({ type: "assistant", message: { content: [{ type: "tool_use", name: "Read", input: { file_path: process.cwd() + "/a.txt" } }] } });
if (prompt.includes("BE SLOW")) await new Promise((r) => setTimeout(r, 60_000));
if (prompt.includes("BREAK")) { console.error("the model is overloaded"); process.exit(1); }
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
  writeFileSync(agent, FAKE_AGENT, { mode: 0o755 });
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
  assert.equal((await reaches(id, "waiting")).repo, repo);
});

test("refuses other websites", async () => {
  assert.equal((await post("/api/runs", { repo, ticket: "x" }, { origin: "https://example.com" })).status, 403);
  assert.equal((await post("/api/runs", { repo, ticket: "x" }, {})).status, 403);
  const status = await new Promise((resolve, reject) => {
    const { port } = new URL(url);
    request({ port, host: "127.0.0.1", path: "/api/events", headers: { host: "example.com" } }, (r) => {
      r.resume();
      resolve(r.statusCode);
    }).on("error", reject).end();
  });
  assert.equal(status, 403);
});
