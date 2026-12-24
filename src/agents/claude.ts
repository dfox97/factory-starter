import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { safeEnv } from "../process.ts";
import { asStageResult, resultSchema, type Agent, type AgentReport, type Check } from "../types.ts";

export type ClaudeOptions = {
  /** Any model name Claude Code accepts. Leave out for its default. */
  model?: string;
  /** Shell commands the agent may run in `write` stages, e.g. "Bash(npm *)". Others are refused. */
  allow?: string[];
  /** Which Claude Code settings to load. Add "user" if your login or provider is set up there. */
  settingSources?: ("user" | "project" | "local")[];
  /** More environment variables to pass to the agent. Commands it runs can read them too. */
  env?: string[];
  /** Path to Claude Code, if `claude` is not on your PATH. */
  command?: string;
};

export function claude(options: ClaudeOptions): Agent {
  const file = options.command ?? "claude";
  // Cloud credentials are only passed when these switches say Claude Code gets its models from there.
  const env = [
    "ANTHROPIC_", "CLAUDE_CONFIG_DIR", "CLAUDE_CODE_OAUTH_TOKEN",
    ...(process.env.CLAUDE_CODE_USE_BEDROCK ? ["CLAUDE_CODE_USE_BEDROCK", "AWS_"] : []),
    ...(process.env.CLAUDE_CODE_USE_VERTEX ? ["CLAUDE_CODE_USE_VERTEX", "GOOGLE_", "CLOUD_ML_", "VERTEX_"] : []),
    ...(options.env ?? []),
  ]; // prettier-ignore
  return {
    env,

    command: ({ sessionId, resume, access }) => ({
      file,
      args: [
        "--print",
        "--output-format", "stream-json", "--verbose",
        "--json-schema", JSON.stringify(resultSchema),
        resume ? "--resume" : "--session-id", sessionId,
        "--setting-sources", (options.settingSources ?? ["project"]).join(","),
        "--strict-mcp-config",
        ...(access === "read"
          ? ["--tools", "Read,Grep,Glob"]
          : ["--permission-mode", "acceptEdits", ...(options.allow?.length ? ["--allowedTools", ...options.allow] : [])]),
        ...(options.model ? ["--model", options.model] : []),
      ],
    }), // prettier-ignore

    parse(log) {
      const report: AgentReport = {};
      let lastText = "";
      for (const line of log.split("\n")) {
        let event: Record<string, unknown>;
        try {
          event = JSON.parse(line);
        } catch {
          if (line.trim()) lastText = line.trim();
          continue;
        }
        if (event?.type !== "result") continue;
        report.costUsd = typeof event.total_cost_usd === "number" ? event.total_cost_usd : undefined;
        report.result = event.is_error ? undefined : asStageResult(event.structured_output);
        if (!report.result) report.error = describe(event);
      }
      if (!report.result) report.error ??= lastText.slice(0, 500) || "It stopped without giving a result.";
      // Only the error counts. The rest of the log includes files the agent read, which may say this too.
      if (report.error?.includes("No conversation found with session ID")) report.sessionMissing = true;
      return report;
    },

    async doctor(): Promise<Check[]> {
      const run = (args: string[]) => promisify(execFile)(file, args, { env: safeEnv(env), timeout: 20_000 });
      try {
        const version = (await run(["--version"])).stdout.trim();
        try {
          const status = JSON.parse((await run(["auth", "status"])).stdout) as { loggedIn?: boolean };
          const ok = status.loggedIn === true;
          return [{ name: "Claude Code", ok, detail: ok ? `${version}, signed in` : "Not signed in. Run: claude auth login" }];
        } catch {
          return [{ name: "Claude Code", ok: false, detail: `${version}, but not signed in. Run: claude auth login` }];
        }
      } catch {
        return [{ name: "Claude Code", ok: false, detail: `Could not run "${file}". Is it installed?` }];
      }
    },
  };
}

function describe(event: Record<string, unknown>): string {
  const errors = Array.isArray(event.errors) ? event.errors.join("; ") : "";
  const text = typeof event.result === "string" ? event.result : "";
  return (errors || text || `Claude Code reported ${String(event.subtype)}`).slice(0, 500);
}
