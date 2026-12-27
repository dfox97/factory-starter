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

type Model = { model: string; displayName: string; hidden?: boolean };

export const harnesses = {
  claude: {
    label: "Claude Code",
    icon: "/claude.svg",
    run: (question: Question) => askCli(question, "claude"),
    accepts: (model: string) => model === "" || /^[a-z0-9][a-z0-9._:/@-]{0,127}(?:\[1m\])?$/i.test(model),
    models: listClaudeModels,
  },
  codex: {
    label: "Codex",
    icon: null,
    run: (question: Question) => askCli(question, "codex"),
    accepts: (model: string) => model === "" || /^[a-z0-9][a-z0-9._:/-]{0,127}$/i.test(model),
    models: listCodexModels,
  },
};

export function listClaudeModels(): Promise<Model[]> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.env.FACTORY_AGENT ?? "claude", [
      "--print", "--verbose", "--input-format", "stream-json", "--output-format", "stream-json",
      "--no-session-persistence", "--strict-mcp-config", "--tools", "", "--setting-sources", "user",
      "--settings", JSON.stringify({ disableAllHooks: true }),
    ], {
      cwd: homedir(),
      stdio: ["pipe", "pipe", "ignore"],
      signal: AbortSignal.timeout(8000),
    });
    const requestId = "factory-models";
    child.on("error", reject);
    child.on("close", () => reject(new Error("Claude Code closed before returning its models.")));
    child.stdin.on("error", reject);
    createInterface({ input: child.stdout }).on("line", (line) => {
      try {
        const event = JSON.parse(line);
        const response = event.response;
        if (event.type !== "control_response" || response?.request_id !== requestId) return;
        if (response.subtype !== "success" || !Array.isArray(response.response?.models))
          throw new Error("Claude Code did not return a model catalog.");
        const models: Model[] = [];
        for (const { value, displayName } of response.response.models) {
          if (typeof value === "string" && value && value !== "default" && typeof displayName === "string"
              && harnesses.claude.accepts(value))
            models.push({ model: value, displayName });
        }
        resolve(models);
        child.kill();
      } catch (error) {
        reject(error);
        child.kill();
      }
    });
    // The initialization handshake returns the picker catalog without submitting a prompt.
    child.stdin.write(JSON.stringify({
      type: "control_request", request_id: requestId, request: { subtype: "initialize" },
    }) + "\n");
  });
}

export function listCodexModels(): Promise<Model[]> {
  return new Promise((resolve, reject) => {
    const child = spawn("codex", ["app-server", "--listen", "stdio://"], {
      cwd: homedir(),
      stdio: ["pipe", "pipe", "ignore"],
      signal: AbortSignal.timeout(8000),
    });
    const models: Model[] = [];
    const send = (message: object) => child.stdin.write(JSON.stringify(message) + "\n");
    const list = (cursor?: string) => send({ id: 2, method: "model/list", params: { cursor } });
    child.on("error", reject);
    child.on("close", () => reject(new Error("Codex closed before returning its models.")));
    child.stdin.on("error", reject);
    createInterface({ input: child.stdout }).on("line", (line) => {
      try {
        const event = JSON.parse(line);
        if (event.id !== 1 && event.id !== 2) return;
        if (event.error) throw new Error(event.error.message);
        if (event.id === 1) {
          send({ method: "initialized" });
          list();
          return;
        }
        for (const item of event.result.data)
          if (!item.hidden && typeof item.model === "string" && typeof item.displayName === "string")
            models.push({ model: item.model, displayName: item.displayName });
        if (event.result.nextCursor) list(event.result.nextCursor);
        else {
          resolve(models);
          child.kill();
        }
      } catch (error) {
        reject(error);
        child.kill();
      }
    });
    send({ id: 1, method: "initialize", params: { clientInfo: { name: "software_factory", version: "0.1.0" } } });
  });
}

export function ask(question: Question): Promise<Answer> {
  return harnesses[question.agent?.harness ?? "claude"].run(question);
}

function askCli({ folder, prompt, signal, onActivity, agent }: Question, cli: "claude" | "codex"): Promise<Answer> {
  const codex = cli === "codex";
  const model = agent?.model || (codex ? undefined : process.env.FACTORY_MODEL);
  const args = codex ? [
    "--ask-for-approval", "never", "exec", "--json", "--sandbox", "read-only", "--ephemeral",
    "--ignore-user-config", "--ignore-rules", "--disable", "hooks", "--no-subagents",
    ...(model ? ["--model", model] : []),
    "-",
  ] : [
    "--print",
    "--output-format", "stream-json", "--verbose",
    // It can read and search inside the repo. It has no way to change files or run commands.
    "--tools", "Read,Grep,Glob",
    "--permission-mode", "dontAsk",
    "--settings", JSON.stringify({ permissions: { blockReadsOutsideWorkingDirectories: true } }),
    // Uses your settings but not the repo's, whose hooks could run commands.
    "--setting-sources", "user",
    "--strict-mcp-config",
    "--disable-slash-commands",
    "--no-session-persistence",
    ...(model ? ["--model", model] : []),
  ];

  return new Promise((resolve, reject) => {
    const child = spawn(codex ? "codex" : process.env.FACTORY_AGENT ?? "claude", args, { cwd: folder, signal });
    let answer: Answer | undefined;
    let problem = "";
    let completed = false;

    createInterface({ input: child.stdout }).on("line", (line) => {
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        return;
      }
      if (codex) {
        if (event.type === "item.started" && event.item?.type === "command_execution")
          onActivity("Running a read-only command");
        if (event.type === "item.completed" && event.item?.type === "agent_message" && event.item.text?.trim())
          answer = { text: event.item.text.trim(), costUsd: null };
        if (event.type === "turn.completed") completed = true;
        if (event.type === "turn.failed" || event.type === "error")
          problem = event.error?.message || event.message || problem;
        return;
      }
      if (event.type === "assistant")
        for (const part of event.message?.content ?? [])
          if (part.type === "tool_use") onActivity(describe(part.name, part.input ?? {}, folder));
      if (event.type === "result") {
        const text = typeof event.result === "string" ? event.result.trim() : "";
        if (event.is_error || !text) problem = text || event.errors?.join("; ") || `It ended with "${event.subtype}".`;
        else answer = { text, costUsd: event.total_cost_usd ?? null };
      }
    });
    child.stderr.on("data", (data) => (problem = (problem + data).slice(-1000)));

    child.on("error", (error: NodeJS.ErrnoException) =>
      reject(error.code === "ENOENT" ? new Error(`${codex ? "Codex" : "Claude Code"} could not be started. Is it installed?`) : error),
    );
    child.on("close", (code) => {
      if (answer && (!codex || (completed && code === 0))) resolve(answer);
      else reject(new Error(problem.trim() || "The agent stopped without giving an answer."));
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
