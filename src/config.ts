import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  agents, codeHosts, environments, trackers,
  type AgentChoice, type CodeHostChoice, type EnvironmentChoice, type TrackerChoice,
} from "./adapters.ts"; // prettier-ignore
import { loadStage } from "./stages.ts";
import { Problem, type Agent, type CodeHost, type Context, type Environment, type Tracker } from "./types.ts";

export type StageConfig = {
  /** "check", "draft-pr", or the name of a Markdown file in stages/. */
  stage: string;
  /** Wait for a person after this stage. */
  approval?: boolean;
  /** Overrides for this stage, e.g. { model: "haiku" }, or a different agent altogether. */
  agent?: Partial<AgentChoice>;
  /** For "check": send failures back to this earlier stage to fix. */
  fixWith?: string;
  /** How many times to do that before asking a person. Default 2. */
  maxFixes?: number;
};

export type Config = {
  /** Where runs, sessions and the database are kept. Keep it outside any repository. */
  dataDir: string;
  /** Folder of stage prompts. */
  stages: string;
  agent: AgentChoice;
  tracker: TrackerChoice;
  codeHost: CodeHostChoice;
  /** Where agents and checks run. Default: directly on this machine. */
  runIn?: EnvironmentChoice;
  /** Run in order, without credentials or ignored files such as node_modules. All must succeed. */
  checks: string[];
  /** The longest any one stage may run. */
  timeoutMinutes: number;
  /** The first is the default. */
  workflows: Record<string, StageConfig[]>;
};

export type Loaded = { config: Config; context: Context; stagesDir: string };

export async function loadConfig(path: string): Promise<Loaded> {
  const file = resolve(path);
  const module = (await import(pathToFileURL(file).href).catch((error: Error) => {
    throw new Problem(`Could not load ${file}: ${error.message}`);
  })) as { default?: Config };
  if (!module.default) throw new Problem(`${file} must export its settings as the default export.`);
  const config = module.default;
  const root = dirname(file);
  const dataDir = resolve(root, config.dataDir.replace(/^~(?=\/|$)/, homedir()));
  const loaded = { config, context: { root, dataDir }, stagesDir: resolve(root, config.stages) };
  validate(loaded);
  return loaded;
}

/** Node ignores types when it runs the settings file, so the rules that matter are checked here. */
function validate({ config, stagesDir }: Loaded): void {
  pick(agents, config.agent.use, "agent");
  pick(trackers, config.tracker.use, "tracker");
  pick(codeHosts, config.codeHost.use, "codeHost");
  createEnvironment(config.runIn);
  if (!config.checks.length) throw new Problem("Settings: list at least one command in checks.");
  if (!(config.timeoutMinutes > 0)) throw new Problem("Settings: timeoutMinutes must be above 0.");
  if (!Object.keys(config.workflows).length) throw new Problem("Settings: define at least one workflow.");
  for (const [name, stages] of Object.entries(config.workflows)) {
    const fail = (message: string): never => {
      throw new Problem(`Settings: workflow "${name}" ${message}`);
    };
    const documents = new Set(["ticket"]);
    const seen = new Set<string>();
    stages.forEach((step, i) => {
      if (seen.has(step.stage)) fail(`lists "${step.stage}" twice.`);
      if (step.stage === "draft-pr" && stages[i - 1]?.stage !== "check")
        fail('must run "check" directly before "draft-pr", so only checked code is delivered.');
      if (step.fixWith && (step.stage !== "check" || !seen.has(step.fixWith)))
        fail(`has fixWith "${step.fixWith}", which must name a stage before "check".`);
      if (!isBuiltIn(step.stage)) {
        const stage = loadStage(stagesDir, step.stage);
        for (const input of stage.inputs)
          if (!documents.has(input)) fail(`runs "${step.stage}" before anything has produced its input "${input}".`);
        documents.add(stage.output);
        pick(agents, step.agent?.use ?? config.agent.use, "agent");
      }
      seen.add(step.stage);
    });
  }
}

export function isBuiltIn(stage: string): boolean {
  return stage === "check" || stage === "draft-pr";
}

function pick<T extends object>(registry: T, name: string, setting: string): T[keyof T] {
  if (!Object.hasOwn(registry, name))
    throw new Problem(`Settings: ${setting} "${name}" is not one of: ${Object.keys(registry).join(", ")}.`);
  return registry[name as keyof T];
}

/** Options are checked against their adapter in the settings file; that link is lost at run time. */
type Factory<T> = (options: object, context: Context) => T;

export function createAgent(choice: AgentChoice, context: Context): Agent {
  return (pick(agents, choice.use, "agent") as Factory<Agent>)(choice, context);
}
export function createTracker(choice: TrackerChoice, context: Context): Tracker {
  return (pick(trackers, choice.use, "tracker") as Factory<Tracker>)(choice, context);
}
export function createCodeHost(choice: CodeHostChoice, context: Context): CodeHost {
  return (pick(codeHosts, choice.use, "codeHost") as Factory<CodeHost>)(choice, context);
}

export function createEnvironment(choice: EnvironmentChoice = { use: "host" }): Environment {
  return (pick(environments, choice.use, "runIn") as (options: object) => Environment)(choice);
}

/** Overrides build on the main agent, unless the stage uses a different one. */
export function stageAgent(main: AgentChoice, override?: Partial<AgentChoice>): AgentChoice {
  if (override?.use && override.use !== main.use) return override as AgentChoice;
  return { ...main, ...override };
}
