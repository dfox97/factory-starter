import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { TestContext } from "node:test";
import { Store } from "../src/store.ts";

const root = join(import.meta.dirname, "..");

export type AgentStep = {
  write?: Record<string, string>;
  /** Text of a file the agent reads, which ends up in its log. */
  reads?: string;
  result?: { outcome?: string; output?: string; summary?: string };
  /** Exit without giving a result. */
  die?: boolean;
  /** Hold until this file exists in the sandbox's agent folder. */
  waitFor?: string;
};
type Call = { session: string; resumed: boolean; prompt: string; args: string[]; pid: number; env: string[] };

/** A throwaway project, settings file and scripted agent, driven through the real command line. */
export function sandbox(
  t: TestContext,
  options: { steps: AgentStep[]; checks?: string[]; approval?: boolean; config?: object; env?: Record<string, string>; limitMs?: number },
) {
  const dir = mkdtempSync(join(tmpdir(), "factory-test-"));
  const agent = join(dir, "agent");
  const project = join(dir, "project");
  const children: ChildProcess[] = [];
  mkdirSync(agent);
  mkdirSync(project);
  mkdirSync(join(dir, "tickets"));
  copyFileSync(join(import.meta.dirname, "fake-claude.mjs"), join(agent, "claude.mjs"));
  chmodSync(join(agent, "claude.mjs"), 0o755);
  writeFileSync(join(agent, "steps.json"), JSON.stringify(options.steps));
  writeFileSync(join(dir, "tickets", "T-1.md"), "# Say hello\n\nCreate hello.txt.\n");
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", project, "-c", "user.name=T", "-c", "user.email=t@example.com", ...args], { encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  writeFileSync(join(project, "readme.txt"), "original\n");
  writeFileSync(join(project, ".gitignore"), "ignored/\n");
  git("add", "-A");
  git("commit", "-q", "-m", "first");

  const config = {
    dataDir: "data",
    stages: join(root, "stages"),
    agent: { use: "claude", command: join(agent, "claude.mjs"), allow: ["Bash(npm *)"] },
    tracker: { use: "file", path: "tickets" },
    codeHost: { use: "local", repository: "project" },
    checks: options.checks ?? ["test -f hello.txt"],
    timeoutMinutes: 1,
    workflows: {
      feature: [
        { stage: "plan", approval: options.approval ?? false },
        { stage: "implement" },
        { stage: "check", fixWith: "implement", maxFixes: 1 },
        { stage: "draft-pr" },
      ],
    },
    ...options.config,
  };
  const configure = (change: object) =>
    writeFileSync(join(dir, "settings.ts"), `export default ${JSON.stringify({ ...config, ...change })};\n`);
  configure({});

  const start = (...args: string[]) => {
    const child = spawn(process.execPath, [join(root, "src/main.ts"), ...args, "--config", join(dir, "settings.ts")], {
      env: { ...process.env, GITHUB_TOKEN: "secret-token", SOME_OTHER_SECRET: "x", ...options.env },
      stdio: ["ignore", "pipe", "pipe"],
      timeout: options.limitMs ?? 15_000, // A command that hangs should fail its test, not stall the suite.
      killSignal: "SIGKILL",
    });
    children.push(child);
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    const done = new Promise<{ code: number | null; output: string }>((resolve) =>
      child.on("close", (code) => resolve({ code, output })),
    );
    return { child, done };
  };
  const calls = () =>
    existsSync(join(agent, "calls.jsonl"))
      ? readFileSync(join(agent, "calls.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as Call)
      : []; // prettier-ignore

  t.after(() => {
    for (const child of children) child.kill("SIGKILL");
    for (const { pid } of calls()) kill(pid);
    rmSync(dir, { recursive: true, force: true });
  });

  return {
    dir,
    git,
    configure,
    calls,
    start,
    factory: (...args: string[]) => start(...args).done,
    allow: (name: string) => writeFileSync(join(agent, name), ""),
    /** Waits until the agent has begun its nth call and written its files. */
    agentReady: (n: number) => until(() => existsSync(join(agent, "ready")) && readFileSync(join(agent, "ready"), "utf8").length >= n),
    inspect() {
      const store = new Store(join(dir, "data"));
      try {
        const run = store.run("T-1");
        return { run, steps: store.steps(run.id), history: store.history(run.id), files: join(dir, "data/runs", run.id, "workspace") };
      } finally {
        store.close();
      }
    },
  };
}

export async function until(condition: () => boolean, limitMs = 10_000): Promise<void> {
  const deadline = Date.now() + limitMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting");
    await sleep(20);
  }
}

export function kill(pid: number): void {
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // Already gone.
  }
}

export const plan: AgentStep = { result: { output: "The plan: write hello.txt", summary: "Planned it." } };
export const build: AgentStep = {
  write: { "hello.txt": "hello\n" },
  result: { output: "Added hello.txt", summary: "Built it." },
};
