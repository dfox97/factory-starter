// Starts the selected coding agent with read-only access and streams its progress.
import { spawn } from "node:child_process";
import { relative } from "node:path";
import { homedir } from "node:os";
import { createInterface } from "node:readline";
import type { AgentSelection } from "./runs.ts";

export type Question = {
  folder: string;
  prompt: string;
  signal: AbortSignal;
  agent?: AgentSelection;
  /** Called with a short line of text whenever the agent does something. */
  onActivity: (text: string) => void;
};

/** `costUsd` is null when the agent does not report it. */
export type Answer = { text: string; costUsd: number | null };

type Model = { model: string; displayName: string };
type UsageWindow = { usedPercent: number; resetsAt?: number };
type Usage = { fiveHour?: UsageWindow; sevenDay?: UsageWindow };

export const harnesses = {
  claude: {
    label: "Claude Code",
    icon: "/claude.svg",
    run: askClaude,
    accepts: (model: string) => model === "" || /^[a-z0-9][a-z0-9._:/@-]{0,127}(?:\[1m\])?$/i.test(model),
    models: listClaudeModels,
    usage: claudeUsage,
  },
  codex: {
    label: "Codex",
    icon: null,
    run: askCodex,
    accepts: (model: string) => model === "" || /^[a-z0-9][a-z0-9._:/-]{0,127}$/i.test(model),
    models: listCodexModels,
    usage: codexUsage,
  },
};

function claudeCommand(): [string, ...string[]] {
  const command = process.env.FACTORY_AGENT ?? "claude";
  return command.endsWith(".mjs") ? [process.execPath, command] : [command];
}

function queryCli<T>(
  [command, ...args]: [string, ...string[]], initial: object,
  read: (message: any, send: (message: object) => void) => T | undefined,
  timeout = 8000,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: homedir(),
      stdio: ["pipe", "pipe", "ignore"],
      signal: AbortSignal.timeout(timeout),
    });
    const send = (message: object) => child.stdin.write(JSON.stringify(message) + "\n");
    child.on("error", reject);
    child.on("close", () => reject(new Error("The agent closed before responding.")));
    child.stdin.on("error", (error) => {
      reject(error);
      child.kill();
    });
    createInterface({ input: child.stdout }).on("line", (line) => {
      try {
        const result = read(JSON.parse(line), send);
        if (result === undefined) return;
        resolve(result);
      } catch (error) {
        reject(error);
      }
      child.kill();
    });
    send(initial);
  });
}

function claudeRequest(requestId: string, subtype: string, fields = {}) {
  return { type: "control_request", request_id: requestId, request: { subtype, ...fields } };
}

function queryClaude<T>(read: (result: any) => T, usage = false) {
  return queryCli([
    ...claudeCommand(),
    "--print", "--verbose", "--input-format", "stream-json", "--output-format", "stream-json",
    "--no-session-persistence", "--strict-mcp-config", "--tools", "", "--setting-sources", "user",
    "--settings", JSON.stringify({ disableAllHooks: true }),
  ], claudeRequest("init", "initialize"), (event, send) => {
    const response = event.response;
    if (event.type !== "control_response" || !["init", "usage"].includes(response?.request_id)) return;
    if (response.subtype !== "success") throw new Error(response.error || "Claude Code did not answer.");
    if (usage && response.request_id === "init") {
      send(claudeRequest("usage", "get_usage", { skip_behaviors: true }));
      return;
    }
    return read(response.response);
  }, usage ? 20_000 : 8000);
}

function queryCodex<T>(method: string, read: (result: any, next: (cursor: string) => void) => T | undefined) {
  return queryCli(["codex", "app-server", "--listen", "stdio://"], {
    id: 1, method: "initialize", params: { clientInfo: { name: "software_factory", version: "0.1.0" } },
  }, (event, send) => {
    const request = (cursor?: string) => send({ id: 2, method, params: method === "model/list" ? { cursor } : undefined });
    if (event.id !== 1 && event.id !== 2) return;
    if (event.error) throw new Error(event.error.message);
    if (event.id === 1) {
      send({ method: "initialized" });
      request();
      return;
    }
    return read(event.result, request);
  });
}

export function listClaudeModels(): Promise<Model[]> {
  return queryClaude((result) => {
    const models: Model[] = [];
    for (const { value, displayName } of result.models)
      if (typeof value === "string" && value && value !== "default" && typeof displayName === "string"
          && harnesses.claude.accepts(value))
        models.push({ model: value, displayName });
    return models;
  });
}

export function listCodexModels(): Promise<Model[]> {
  const models: Model[] = [];
  return queryCodex("model/list", (result, next) => {
    for (const item of result.data)
      if (!item.hidden && typeof item.model === "string" && typeof item.displayName === "string")
        models.push({ model: item.model, displayName: item.displayName });
    if (result.nextCursor) next(result.nextCursor);
    else return models;
  });
}

function usageWindow(usedPercent: unknown, resetsAt: number): UsageWindow | undefined {
  if (typeof usedPercent !== "number" || !Number.isFinite(usedPercent)) return;
  return { usedPercent, resetsAt: Number.isFinite(resetsAt) ? resetsAt : undefined };
}

function claudeUsage(): Promise<Usage> {
  return queryClaude((result) => {
    const { five_hour, seven_day } = result.rate_limits ?? {};
    return {
      fiveHour: usageWindow(five_hour?.utilization, Date.parse(five_hour?.resets_at)),
      sevenDay: usageWindow(seven_day?.utilization, Date.parse(seven_day?.resets_at)),
    };
  }, true);
}

function codexUsage(): Promise<Usage> {
  return queryCodex("account/rateLimits/read", (result) => {
    const limits = result.rateLimitsByLimitId?.codex ?? result.rateLimits;
    const windows = [limits?.primary, limits?.secondary];
    const window = (minutes: number) => {
      const entry = windows.find((item) => item?.windowDurationMins === minutes);
      return usageWindow(entry?.usedPercent, typeof entry?.resetsAt === "number" ? entry.resetsAt * 1000 : NaN);
    };
    return { fiveHour: window(300), sevenDay: window(10080) };
  });
}

export function ask(question: Question): Promise<Answer> {
  return harnesses[question.agent?.harness ?? "claude"].run(question);
}

type Output = { answer?: Answer; problem: string; completed?: boolean };

function askClaude(question: Question): Promise<Answer> {
  const model = question.agent?.model || process.env.FACTORY_MODEL;
  return runCli(question, "Claude Code", [
    ...claudeCommand(),
    "--print", "--output-format", "stream-json", "--verbose",
    // Read and search only. Use user settings so repo hooks cannot run.
    "--tools", "Read,Grep,Glob",
    "--permission-mode", "dontAsk",
    "--settings", JSON.stringify({ permissions: { blockReadsOutsideWorkingDirectories: true } }),
    "--setting-sources", "user",
    "--strict-mcp-config",
    "--disable-slash-commands",
    "--no-session-persistence",
    ...(model ? ["--model", model] : []),
  ], (event, output) => {
    if (event.type === "assistant")
      for (const part of event.message?.content ?? [])
        if (part.type === "tool_use") question.onActivity(describe(part.name, part.input ?? {}, question.folder));
    if (event.type === "result") {
      const text = typeof event.result === "string" ? event.result.trim() : "";
      if (event.is_error || !text) output.problem = text || event.errors?.join("; ") || `It ended with "${event.subtype}".`;
      else output.answer = { text, costUsd: event.total_cost_usd ?? null };
    }
  }, () => true);
}

function askCodex(question: Question): Promise<Answer> {
  const model = question.agent?.model;
  return runCli(question, "Codex", [
    "codex", "--ask-for-approval", "never", "exec", "--json", "--sandbox", "read-only", "--ephemeral",
    "--ignore-user-config", "--ignore-rules", "--disable", "hooks", "--no-subagents",
    ...(model ? ["--model", model] : []),
    "-",
  ], (event, output) => {
    if (event.type === "item.started" && event.item?.type === "command_execution")
      question.onActivity("Running a read-only command");
    if (event.type === "item.completed" && event.item?.type === "agent_message" && event.item.text?.trim())
      output.answer = { text: event.item.text.trim(), costUsd: null };
    if (event.type === "turn.completed") output.completed = true;
    if (event.type === "turn.failed" || event.type === "error")
      output.problem = event.error?.message || event.message || output.problem;
  }, (output, code) => output.completed === true && code === 0);
}

function runCli(
  { folder, prompt, signal }: Question, label: string, [command, ...args]: [string, ...string[]],
  read: (event: any, output: Output) => void, succeeded: (output: Output, code: number | null) => boolean,
): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: folder, signal });
    const output: Output = { problem: "" };
    createInterface({ input: child.stdout }).on("line", (line) => {
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        return;
      }
      read(event, output);
    });
    child.stderr.on("data", (data) => (output.problem = (output.problem + data).slice(-1000)));
    child.on("error", (error: NodeJS.ErrnoException) =>
      reject(error.code === "ENOENT" ? new Error(`${label} could not be started. Is it installed?`) : error),
    );
    child.on("close", (code) => {
      if (output.answer && succeeded(output, code)) resolve(output.answer);
      else reject(new Error(output.problem.trim() || "The agent stopped without giving an answer."));
    });
    child.stdin.on("error", () => {}); // It closed early. "close" reports why.
    child.stdin.end(prompt);
  });
}

function describe(tool: string, input: Record<string, string>, folder: string): string {
  if (tool === "Read") return `Reading ${relative(folder, input.file_path ?? "") || "a file"}`;
  if (tool === "Grep") return `Searching for ${input.pattern}`;
  if (tool === "Glob") return `Looking for ${input.pattern}`;
  return tool;
}
