import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { devcontainer } from "../src/environments/devcontainer.ts";
import { sandbox, until } from "./helpers.ts";

const works = (file: string, ...args: string[]) => {
  try {
    return Boolean(execFileSync(file, args, { stdio: ["ignore", "pipe", "ignore"] }));
  } catch {
    return false;
  }
};
const skip = works("docker", "info") && works("devcontainer", "--version") ? false : "needs Docker and the Dev Container CLI";
const docker = (...args: string[]) => execFileSync("docker", args, { encoding: "utf8" }).trim();

/** Plans at once. The first time it builds, it leaves a program in the background and hangs. */
const AGENT = `#!/bin/sh
cat > /tmp/prompt
result() { printf '{"type":"result","is_error":false,"structured_output":{"outcome":"done","output":"%s","summary":""}}\\n' "$1"; }
case "$*" in *"--tools Read"*) result "The plan"; exit;; esac
if [ ! -e /tmp/hung ]; then
  touch /tmp/hung; setsid sleep 301 & mkdir -p ignored; touch ignored/ready; sleep 302
fi
echo hello > hello.txt
env | cut -d= -f1 | sort > seen.txt
echo "shared:$SHARED" >> seen.txt
result Built
`;

function project(t: TestContext, dockerfile: string, config: object) {
  let id: string | undefined;
  t.after(() => {
    const left = id && docker("ps", "--all", "--quiet", "--filter", `label=factory.run=${id}`);
    if (left) docker("rm", "--force", ...left.split("\n"));
  });
  const s = sandbox(t, {
    steps: [],
    checks: ["test -f /etc/alpine-release", "grep hello hello.txt"],
    config: { agent: { use: "claude", command: "./agent.sh" }, runIn: { use: "devcontainer" }, timeoutMinutes: 2 },
    env: { ANTHROPIC_API_KEY: "key", CLAUDE_CONFIG_DIR: "/tmp" },
    limitMs: 120_000,
  });
  const files = join(s.dir, "project");
  mkdirSync(join(files, ".devcontainer"));
  writeFileSync(join(files, ".devcontainer/Dockerfile"), dockerfile);
  writeFileSync(join(files, ".devcontainer/devcontainer.json"), JSON.stringify({ build: { dockerfile: "Dockerfile" }, ...config }));
  writeFileSync(join(files, "agent.sh"), AGENT, { mode: 0o755 });
  s.git("add", "-A");
  s.git("commit", "-q", "-m", "Add a dev container");
  const container = (...filters: string[]) => docker("ps", "--quiet", "--filter", `label=factory.run=${id}`, ...filters);
  /** Waits until the agent is building, with a program in the background. */
  const hanging = () =>
    until(() => {
      const [run] = existsSync(join(s.dir, "data/runs")) ? readdirSync(join(s.dir, "data/runs")) : [];
      id ??= run;
      return existsSync(join(s.dir, "data/runs", id ?? "", "workspace/ignored/ready"));
    }, 110_000);
  return { ...s, container, hanging, processes: () => docker("exec", container(), "ps", "-o", "args") };
}

const USER = "FROM alpine:3.22\nRUN adduser -D dev\n";
const asUser = {
  remoteUser: "dev",
  postCreateCommand: "echo setup > setup.txt",
  containerEnv: { SHARED: "${localEnv:GITHUB_TOKEN}" },
};

describe("dev container", { concurrency: true }, () => {
  it("keeps credentials off the command line, and leaves out paths on this machine", () => {
    process.env.ANTHROPIC_API_KEY = "very-secret";
    process.env.CLAUDE_CONFIG_DIR = import.meta.dirname;
    const program = { file: "agent", args: ["--print"], input: "The prompt", env: ["ANTHROPIC_", "CLAUDE_CONFIG_DIR"] };
    const command = devcontainer({}).command({ id: "t-1", files: "/work" }, program);
    assert.doesNotMatch(JSON.stringify([command.args, command.env]), /very-secret/);
    assert.match(command.input, /^(ANTHROPIC_\w+=.*\n)*ANTHROPIC_API_KEY=very-secret\n(ANTHROPIC_\w+=.*\n)*\nThe prompt$/);
  });

  it("pauses, resumes and delivers, with nothing left running", { skip }, async (t) => {
    const s = project(t, USER, asUser);
    const { child, done } = s.start("start", "T-1");
    await s.hanging();
    assert.match(s.processes(), /sleep 301[\s\S]*sleep 302|sleep 302[\s\S]*sleep 301/);
    child.kill("SIGINT");
    assert.match((await done).output, /is paused/);
    assert.doesNotMatch(s.processes(), /sleep 30|agent\.sh/);

    const resumed = await s.factory("resume", "T-1");
    assert.equal(resumed.code, 0, resumed.output);
    const { run } = s.inspect();
    assert.deepEqual(s.git("diff", "--name-only", "main", run.branch).split("\n"), ["hello.txt", "seen.txt"], "setup.txt is not delivered");
    const seen = s.git("show", `${run.branch}:seen.txt`).split("\n");
    assert.ok(seen.includes("ANTHROPIC_API_KEY"));
    for (const name of ["GITHUB_TOKEN", "SOME_OTHER_SECRET", "CLAUDE_CONFIG_DIR"]) assert.ok(!seen.includes(name), name);
    assert.ok(seen.includes("shared:"), "devcontainer.json cannot pass on the token either");
    assert.equal(s.container("--all"), "", "the container is removed");
  });

  it("stops an agent that was left running inside before starting another", { skip }, async (t) => {
    const s = project(t, USER, asUser);
    const { child, done } = s.start("start", "T-1");
    await s.hanging();
    child.kill("SIGKILL");
    process.kill(-s.inspect().steps[1]!.pid!, "SIGKILL");
    await done;
    assert.match(s.processes(), /sleep 302/, "it survives on the inside");
    const resumed = await s.factory("resume", "T-1");
    assert.equal(resumed.code, 0, resumed.output);
    assert.equal(s.container("--all"), "");
  });

  it("explains when files would belong to another user", { skip: skip || (process.platform !== "linux" && "only matters on Linux") }, async (t) => {
    const s = project(t, "FROM alpine:3.22\n", {});
    assert.match((await s.factory("start", "T-1")).output, /Set "remoteUser"/);
    await s.factory("cancel", "T-1");
    const label = `label=factory.run=${s.inspect().run.id}`;
    assert.equal(docker("ps", "--all", "--quiet", "--filter", label), "");
  });
});
