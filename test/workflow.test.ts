import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { build, plan, sandbox } from "./helpers.ts";

describe("workflow", { concurrency: true }, () => {
  it("goes from ticket to draft, waiting for approval of the plan", async (t) => {
    const s = sandbox(t, { steps: [plan, build], approval: true });
    const started = await s.factory("start", "T-1");
    assert.equal(started.code, 0, started.output);
    assert.match(started.output, /The plan: write hello\.txt/);
    assert.equal(s.inspect().run.status, "awaiting_approval");
    assert.equal(s.calls().length, 1, "nothing is built before approval");

    const approved = await s.factory("approve", "T-1");
    assert.equal(approved.code, 0, approved.output);
    const { run, history } = s.inspect();
    assert.equal(run.status, "completed");
    assert.equal(s.git("show", `${run.branch}:hello.txt`), "hello");
    assert.equal(s.git("rev-list", "--count", `main..${run.branch}`), "1", "checkpoints are squashed");
    assert.equal(s.git("rev-parse", "main"), s.git("rev-parse", `${run.branch}^`), "main is untouched");
    assert.match(readFileSync(run.url!, "utf8"), /Added hello\.txt/);

    const summaries = history.filter((h) => h.type === "summary");
    assert.deepEqual(summaries.map((h) => h.stage), ["plan", "implement", "check", "draft-pr"]); // prettier-ignore
    assert.equal(summaries[1]!.body, "Built it.");
    assert.equal(summaries[1]!.ticket_key, "T-1");
    assert.equal(summaries[1]!.session_id, s.calls()[1]!.session);
  });

  it("gives each stage its inputs, read-only access where set, and no credentials", async (t) => {
    const s = sandbox(t, { steps: [plan, build] });
    await s.factory("start", "T-1");
    const [first, second] = s.calls();
    assert.match(first!.prompt, /Create hello\.txt/);
    assert.ok(first!.args.join(" ").includes("--tools Read,Grep,Glob"));
    assert.match(second!.prompt, /<plan>\nThe plan: write hello\.txt/);
    assert.ok(second!.args.join(" ").includes("--allowedTools Bash(npm *)"));
    assert.notEqual(first!.session, second!.session);
    for (const call of s.calls()) {
      assert.ok(!call.env.includes("GITHUB_TOKEN"));
      assert.ok(!call.env.includes("SOME_OTHER_SECRET"));
      assert.ok(!JSON.stringify(call.args).includes("Create hello.txt"), "the prompt is not on the command line");
    }
  });

  it("gives the agent cloud credentials only when Claude Code is set to use that cloud", async (t) => {
    const cloud = { AWS_SECRET_ACCESS_KEY: "x", GOOGLE_API_KEY: "x", CLAUDE_CODE_MESSAGING_TOKEN: "x", ANTHROPIC_API_KEY: "x" };
    const seen = async (env: Record<string, string>) => {
      const s = sandbox(t, { steps: [plan, build], env });
      await s.factory("start", "T-1");
      return s.calls()[1]!.env.filter((name) => name in cloud).sort();
    };
    assert.deepEqual(await seen(cloud), ["ANTHROPIC_API_KEY"]);
    assert.deepEqual(await seen({ ...cloud, CLAUDE_CODE_USE_BEDROCK: "1" }), ["ANTHROPIC_API_KEY", "AWS_SECRET_ACCESS_KEY"]);
  });

  it("keeps credentials from checks", async (t) => {
    const s = sandbox(t, { steps: [plan, build], checks: ['test -z "$GITHUB_TOKEN$SOME_OTHER_SECRET"'] });
    assert.equal((await s.factory("start", "T-1")).code, 0);
  });

  it("discards anything written by a read-only stage", async (t) => {
    const s = sandbox(t, { steps: [{ ...plan, write: { "sneaky.txt": "x", "readme.txt": "changed" } }, build] });
    await s.factory("start", "T-1");
    const { run } = s.inspect();
    assert.equal(s.git("diff", "--name-only", "main", run.branch), "hello.txt");
  });

  it("changes the plan in the same session when asked", async (t) => {
    const again = { result: { output: "A better plan", summary: "" } };
    const s = sandbox(t, { steps: [plan, again, build], approval: true });
    await s.factory("start", "T-1");
    assert.match((await s.factory("retry", "T-1")).output, /Say what to change/);
    const retried = await s.factory("retry", "T-1", "--note", "Use fewer files");
    assert.match(retried.output, /A better plan/);
    const [first, second] = s.calls();
    assert.equal(second!.session, first!.session);
    assert.ok(second!.resumed);
    assert.match(second!.prompt, /Use fewer files/);
    await s.factory("approve", "T-1");
    assert.match(s.calls()[2]!.prompt, /<plan>\nA better plan/);
  });

  it("sends failed checks back to the agent, then asks a person", async (t) => {
    const bad = { ...build, write: { "hello.txt": "wrong\n" } };
    const s = sandbox(t, { steps: [plan, bad, bad, build], checks: ["echo looking", "grep hello hello.txt || (echo NOT-A-GREETING; exit 1)"] });
    const started = await s.factory("start", "T-1");
    assert.equal(started.code, 1);
    assert.equal(s.inspect().run.status, "needs_attention");
    assert.match(s.inspect().run.problem!, /NOT-A-GREETING/);
    assert.equal(s.calls().length, 3, "one automatic fix, as set by maxFixes");
    assert.equal(s.calls()[2]!.session, s.calls()[1]!.session);
    assert.match(s.calls()[2]!.prompt, /NOT-A-GREETING/);

    const retried = await s.factory("retry", "T-1", "--note", "It must say hello");
    assert.equal(retried.code, 0, retried.output);
    assert.match(s.calls()[3]!.prompt, /It must say hello[\s\S]*NOT-A-GREETING/);
    assert.equal(s.inspect().run.status, "completed");
  });

  it("delivers exactly what was checked, not files the checks changed", async (t) => {
    const s = sandbox(t, { steps: [plan, build], checks: ["echo junk > junk.txt", "echo edited > readme.txt"] });
    await s.factory("start", "T-1");
    assert.equal(s.git("diff", "--name-only", "main", s.inspect().run.branch), "hello.txt");
  });

  it("does not let checks rely on ignored files, which are not delivered", async (t) => {
    const s = sandbox(t, { steps: [plan, { ...build, write: { "hello.txt": "hello\n", "ignored/lib.txt": "x" } }], checks: ["test ! -e ignored"] });
    const started = await s.factory("start", "T-1");
    assert.equal(started.code, 0, started.output);
  });

  it("lists the checks that ran, even if the settings have changed since", async (t) => {
    const s = sandbox(t, { steps: [plan, build], approval: true });
    await s.factory("start", "T-1");
    s.configure({ checks: ["never-ran"] });
    assert.equal((await s.factory("approve", "T-1")).code, 0);
    assert.match(readFileSync(s.inspect().run.url!, "utf8"), /Checks passed:\*\* `test -f hello\.txt`/);
  });

  it("checks a fix made by hand without calling the agent", async (t) => {
    const bad = { ...build, write: { "hello.txt": "wrong\n" } };
    const s = sandbox(t, { steps: [plan, bad, bad, bad], checks: ["grep hello hello.txt"] });
    await s.factory("start", "T-1");
    writeFileSync(join(s.inspect().files, "hello.txt"), "hello by hand\n");
    assert.equal((await s.factory("retry", "T-1")).code, 0);
    assert.equal(s.calls().length, 3);
    assert.equal(s.git("show", `${s.inspect().run.branch}:hello.txt`), "hello by hand");
  });

  it("keeps what a failed check left behind out of the fix", async (t) => {
    const bad = { ...build, write: { "hello.txt": "wrong\n" } };
    const s = sandbox(t, { steps: [plan, bad, build], checks: ["echo junk > junk.txt", "grep hello hello.txt"] });
    const started = await s.factory("start", "T-1");
    assert.equal(started.code, 0, started.output);
    assert.equal(s.git("diff", "--name-only", "main", s.inspect().run.branch), "hello.txt");
  });

  it("stops when the agent is blocked and passes on the answer", async (t) => {
    const blocked = { write: { "half.txt": "half" }, result: { outcome: "blocked", output: "Which greeting?", summary: "Stuck." } };
    const s = sandbox(t, { steps: [plan, blocked, build] });
    const started = await s.factory("start", "T-1");
    assert.match(started.output, /Which greeting\?/);
    await s.factory("retry", "T-1", "--note", "Say hello");
    const { run } = s.inspect();
    assert.equal(run.status, "completed");
    assert.match(s.calls()[2]!.prompt, /Say hello/);
    assert.equal(s.git("show", `${run.branch}:half.txt`), "half", "unfinished work is kept");
  });

  it("rolls the code back to the last good stage and starts afresh", async (t) => {
    const mess = { write: { "mess.txt": "x", "readme.txt": "broken" }, result: { outcome: "blocked", output: "Lost", summary: "" } };
    const s = sandbox(t, { steps: [plan, mess, build] });
    await s.factory("start", "T-1");
    const rolled = await s.factory("rollback", "T-1", "--note", "Keep it simple");
    assert.equal(rolled.code, 0, rolled.output);
    const { run, files } = s.inspect();
    assert.equal(s.git("diff", "--name-only", "main", run.branch), "hello.txt");
    const call = s.calls()[2]!;
    assert.equal(call.resumed, false, "a fresh session, not the one that got lost");
    assert.match(call.prompt, /Keep it simple[\s\S]*<plan>/);
    assert.ok(existsSync(join(files, ".git")), "the agent's own repository survives");
    const saved = ["--git-dir", join(files, "../checkpoints.git")];
    const discarded = s.git(...saved, "for-each-ref", "--format=%(refname)", "refs/factory/discarded");
    assert.equal(s.git(...saved, "show", `${discarded}:mess.txt`), "x", "what was thrown away can be recovered");
  });

  it("rolls back to an earlier stage", async (t) => {
    const bad = { ...build, write: { "bad.txt": "x" } };
    const s = sandbox(t, { steps: [plan, bad, bad, build] });
    await s.factory("start", "T-1");
    assert.equal(s.inspect().run.status, "needs_attention");
    assert.equal((await s.factory("rollback", "T-1", "--to", "implement")).code, 0);
    assert.equal(s.git("diff", "--name-only", "main", s.inspect().run.branch), "hello.txt");
  });

  it("has nothing to deliver when nothing changed", async (t) => {
    const s = sandbox(t, { steps: [plan, { result: {} }], checks: ["true"] });
    assert.match((await s.factory("start", "T-1")).output, /Nothing changed/);
  });

  it("allows one unfinished run per ticket", async (t) => {
    const s = sandbox(t, { steps: [plan, plan], approval: true });
    await s.factory("start", "T-1");
    assert.match((await s.factory("start", "T-1")).output, /already has an unfinished run/);
    assert.match((await s.factory("cancel", "T-1")).output, /cancelled/);
    assert.equal((await s.factory("start", "T-1")).code, 0);
  });

  it("refuses keys that are not plain names, and unknown tickets", async (t) => {
    const s = sandbox(t, { steps: [] });
    assert.match((await s.factory("start", "../secrets")).output, /not a valid ticket key/);
    assert.match((await s.factory("start", "T-2")).output, /No ticket file/);
  });

  it("is not affected by what an agent does to its own Git setup", async (t) => {
    const s = sandbox(t, { steps: [plan, build], approval: true });
    await s.factory("start", "T-1");
    const { files } = s.inspect();
    const marker = join(s.dir, "hook-ran");
    writeFileSync(join(files, ".git/hooks/pre-commit"), `#!/bin/sh\ntouch ${marker}\n`, { mode: 0o755 });
    writeFileSync(join(files, ".git/hooks/pre-push"), `#!/bin/sh\ntouch ${marker}\n`, { mode: 0o755 });
    assert.equal((await s.factory("approve", "T-1")).code, 0);
    assert.equal(existsSync(marker), false);
  });
});
