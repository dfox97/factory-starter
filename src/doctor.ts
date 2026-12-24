import { mkdir, access, constants } from "node:fs/promises";
import { createAgent, createCodeHost, createEnvironment, createTracker, stageAgent, type Loaded } from "./config.ts";
import { git, hasIdentity } from "./git.ts";
import type { Check } from "./types.ts";

export async function doctor({ config, context }: Loaded): Promise<Check[]> {
  const major = Number(process.versions.node.split(".")[0]);
  const choices = [config.agent, ...Object.values(config.workflows).flat().map((s) => stageAgent(config.agent, s.agent))];
  const programs = new Map(choices.map((c) => [`${c.use}:${"command" in c ? c.command : ""}`, c]));
  const environment = createEnvironment(config.runIn);
  const results = await Promise.all([
    [{ name: "Node", ok: major >= 24, detail: `${process.version}${major >= 24 ? "" : ", needs 24 or newer"}` }],
    checkGit(),
    checkData(context.dataDir),
    environment.doctor(),
    ...(environment.onThisMachine
      ? [...programs.values()].map((choice) => createAgent(choice, context).doctor())
      : [[{ name: "Agent", ok: true, detail: "Not checked here. It runs inside the environment, and a run will say if it cannot" }]]),
    createTracker(config.tracker, context).doctor(),
    createCodeHost(config.codeHost, context).doctor(),
  ]);
  return results.flat();
}

async function checkGit(): Promise<Check[]> {
  try {
    const version = await git(["--version"]);
    const who = (await hasIdentity()) ? "" : ", no user.email set so commits will be by Factory";
    return [{ name: "Git", ok: true, detail: version + who }];
  } catch {
    return [{ name: "Git", ok: false, detail: "Git is not installed" }];
  }
}

async function checkData(directory: string): Promise<Check[]> {
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await access(directory, constants.W_OK);
    return [{ name: "Data folder", ok: true, detail: directory }];
  } catch {
    return [{ name: "Data folder", ok: false, detail: `Cannot write to ${directory}` }];
  }
}
