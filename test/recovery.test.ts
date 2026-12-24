import assert from "node:assert/strict";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { identify } from "../src/process.ts";
import { build, kill, plan, sandbox, until } from "./helpers.ts";

const half = { write: { "hello.txt": "hel" }, waitFor: "go" };

describe("recovery", { concurrency: true }, () => {
  it("resumes the same session after the factory and the agent are both killed", async (t) => {
    const s = sandbox(t, { steps: [plan, half, build] });
    const { child, done } = s.start("start", "T-1");
    await s.agentReady(2);
    child.kill("SIGKILL");
    kill(s.calls()[1]!.pid);
    await done;
    assert.equal(s.inspect().run.status, "running");

    const resumed = await s.factory("resume");
    assert.equal(resumed.code, 0, resumed.output);
    const calls = s.calls();
    assert.equal(calls.length, 3, "the finished plan is not repeated");
    assert.equal(calls[2]!.session, calls[1]!.session);
    assert.ok(calls[2]!.resumed);
    assert.match(calls[2]!.prompt, /interrupted/);
    assert.equal(s.inspect().run.status, "completed");
  });

  it("waits for an agent that outlived the factory instead of starting a second one", async (t) => {
    const s = sandbox(t, { steps: [plan, { ...build, waitFor: "go" }] });
    const { child, done } = s.start("start", "T-1");
    await s.agentReady(2);
    child.kill("SIGKILL");
    await done;
    assert.ok(identify(s.calls()[1]!.pid), "the agent is still working");

    const resumed = s.factory("resume", "T-1");
    await until(() => s.inspect().run.status === "running");
    s.allow("go");
    assert.equal((await resumed).code, 0);
    assert.equal(s.calls().length, 2, "its result was used");
    assert.equal(s.inspect().run.status, "completed");
  });

  it("uses the result of an agent that finished while the factory was down", async (t) => {
    const s = sandbox(t, { steps: [plan, { ...build, waitFor: "go" }] });
    const { child, done } = s.start("start", "T-1");
    await s.agentReady(2);
    child.kill("SIGKILL");
    await done;
    s.allow("go");
    await until(() => !identify(s.calls()[1]!.pid));
    assert.equal((await s.factory("resume", "T-1")).code, 0);
    assert.equal(s.calls().length, 2);
  });

  it("resumes by itself once, then asks a person", async (t) => {
    const s = sandbox(t, { steps: [plan, { die: true }, { die: true }, build] });
    const started = await s.factory("start", "T-1");
    assert.equal(started.code, 1);
    assert.match(started.output, /stopped twice without finishing/);
    assert.equal(s.calls().length, 3);
    assert.equal((await s.factory("retry", "T-1")).code, 0);
    assert.equal(new Set(s.calls().slice(1).map((c) => c.session)).size, 1, "always the same session"); // prettier-ignore
  });

  it("starts a new session with the full prompt if the old one is gone", async (t) => {
    const s = sandbox(t, { steps: [plan, half, build] });
    const { child, done } = s.start("start", "T-1");
    await s.agentReady(2);
    child.kill("SIGKILL");
    kill(s.calls()[1]!.pid);
    await done;
    rmSync(join(s.dir, "agent", "sessions"), { recursive: true });
    const resumed = await s.factory("resume", "T-1");
    assert.equal(resumed.code, 0, resumed.output);
    const [, old, tried, fresh] = s.calls();
    assert.equal(tried!.session, old!.session);
    assert.notEqual(fresh!.session, old!.session);
    assert.equal(fresh!.resumed, false);
    assert.match(fresh!.prompt, /<plan>/);
  });

  it("lets only one factory work on a run", async (t) => {
    const s = sandbox(t, { steps: [plan, { ...build, waitFor: "go" }] });
    const first = s.start("start", "T-1");
    await s.agentReady(2);
    assert.match((await s.factory("resume", "T-1")).output, /already being worked on/);
    assert.match((await s.factory("resume")).output, /Nothing to resume/);
    s.allow("go");
    assert.equal((await first.done).code, 0);
  });

  it("pauses on Ctrl+C without using up the automatic resume", async (t) => {
    const s = sandbox(t, { steps: [plan, half, { die: true }, build] });
    const { child, done } = s.start("start", "T-1");
    await s.agentReady(2);
    child.kill("SIGINT");
    assert.match((await done).output, /is paused/);
    assert.equal(identify(s.calls()[1]!.pid), undefined, "the agent has stopped");
    assert.equal((await s.factory("resume", "T-1")).code, 0);
    assert.equal(s.inspect().run.status, "completed");
  });

  it("cancels from another terminal", async (t) => {
    const s = sandbox(t, { steps: [plan, half] });
    const { done } = s.start("start", "T-1");
    await s.agentReady(2);
    await s.factory("cancel", "T-1");
    assert.equal(identify(s.calls()[1]!.pid), undefined);
    assert.match((await done).output, /is cancelled/);
    assert.equal(s.inspect().run.status, "cancelled");
    assert.equal(s.calls().length, 2, "it was not resumed");
  });

  it("does not mistake something the agent read for a missing session", async (t) => {
    const dies = { reads: "No conversation found with session ID: 1", die: true };
    const s = sandbox(t, { steps: [plan, dies, dies, dies, dies] });
    assert.match((await s.factory("start", "T-1")).output, /stopped twice without finishing/);
    const [, first, second, ...more] = s.calls();
    assert.equal(second!.session, first!.session);
    assert.deepEqual(more, [], "it does not keep starting agents");
  });

  // The first time, these checks leave files behind and hang. The marker is beside the workspace.
  const messy = ["test -f ../tried || (echo junk > junk.txt; echo edited > readme.txt; touch ../tried; sleep 30)"];
  const hanging = (s: ReturnType<typeof sandbox>) => until(() => existsSync(join(s.inspect().files, "../tried")));

  it("runs interrupted checks again, without what they left behind", async (t) => {
    const s = sandbox(t, { steps: [plan, build], checks: messy });
    const { child, done } = s.start("start", "T-1");
    await s.agentReady(2);
    await hanging(s);
    child.kill("SIGKILL");
    process.kill(-s.inspect().steps[2]!.pid!, "SIGKILL");
    await done;
    const resumed = await s.factory("resume", "T-1");
    assert.equal(resumed.code, 0, resumed.output);
    assert.equal(s.git("diff", "--name-only", "main", s.inspect().run.branch), "hello.txt");
  });

  it("leaves nothing behind when checks are paused", async (t) => {
    const s = sandbox(t, { steps: [plan, build], checks: messy });
    const { child, done } = s.start("start", "T-1");
    await s.agentReady(2);
    await hanging(s);
    child.kill("SIGINT");
    assert.match((await done).output, /is paused/);
    assert.equal((await s.factory("resume", "T-1")).code, 0);
    assert.equal(s.git("diff", "--name-only", "main", s.inspect().run.branch), "hello.txt");
  });

  it("leaves nothing behind when checks take too long, and can run just the checks again", async (t) => {
    const s = sandbox(t, { steps: [plan, build], checks: messy, config: { timeoutMinutes: 0.03 } });
    assert.match((await s.factory("start", "T-1")).output, /ran for more than/);
    assert.equal((await s.factory("retry", "T-1")).code, 0);
    assert.equal(s.calls().length, 2, "the agent was not asked to fix anything");
    assert.equal(s.git("diff", "--name-only", "main", s.inspect().run.branch), "hello.txt");
  });
});
