#!/usr/bin/env node
// Stands in for Claude Code: same flags and output format, but follows a script.
// The first entry of steps.json is what this call does; each call uses up one entry.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const home = dirname(process.argv[1]);
const args = process.argv.slice(2);
const value = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);

if (args[0] === "--version") console.log("fake 1.0");
else if (args[0] === "auth") console.log(JSON.stringify({ loggedIn: true }));
else {
  const prompt = readFileSync(0, "utf8");
  if (!prompt) {
    console.error("Error: Input must be provided");
    process.exit(1);
  }
  const resumed = value("--resume");
  const session = resumed ?? value("--session-id");
  const known = join(home, "sessions", session);
  appendFileSync(join(home, "calls.jsonl"), `${JSON.stringify({ session, resumed: Boolean(resumed), prompt, args, pid: process.pid, env: Object.keys(process.env) })}\n`);
  if (resumed && !existsSync(known)) {
    console.error(`No conversation found with session ID: ${session}`);
    process.exit(1);
  }
  mkdirSync(dirname(known), { recursive: true });
  writeFileSync(known, "");

  const [step, ...rest] = JSON.parse(readFileSync(join(home, "steps.json"), "utf8"));
  writeFileSync(join(home, "steps.json"), JSON.stringify(rest));
  for (const [file, text] of Object.entries(step.write ?? {})) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  }
  console.log(JSON.stringify({ type: "system", subtype: "init" }));
  if (step.reads) console.log(JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", content: step.reads }] } }));
  appendFileSync(join(home, "ready"), "x");
  while (step.waitFor && !existsSync(join(home, step.waitFor))) await sleep(20);
  if (step.die) process.exit(1);
  console.log(
    JSON.stringify({
      type: "result", subtype: "success", is_error: false, total_cost_usd: 0.01,
      structured_output: { outcome: "done", output: "", summary: "", ...step.result },
    }),
  ); // prettier-ignore
}
