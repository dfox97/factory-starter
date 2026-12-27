// The only file that knows which coding agent is used. To use another one, replace the body of
// `ask`: start it in `folder` so that it can only read, give it `prompt`, and return its answer.
import { spawn } from "node:child_process";
import { relative } from "node:path";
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

export function ask({ folder, prompt, signal, onActivity, agent }: Question): Promise<Answer> {
  const model = agent?.model || process.env.FACTORY_MODEL;
  const args = [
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
    const child = spawn(process.env.FACTORY_AGENT ?? "claude", args, { cwd: folder, signal });
    let answer: Answer | undefined;
    let problem = "";

    createInterface({ input: child.stdout }).on("line", (line) => {
      let event;
      try {
        event = JSON.parse(line);
      } catch {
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
      reject(error.code === "ENOENT" ? new Error("Claude Code could not be started. Is it installed?") : error),
    );
    child.on("close", () => {
      if (answer) resolve(answer);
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
