import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Problem, type Access } from "./types.ts";

export type Stage = { name: string; access: Access; inputs: string[]; output: string; prompt: string };

/** Reads stages/<name>.md: a few `key: value` lines between `---` markers, then the prompt. */
export function loadStage(directory: string, name: string): Stage {
  const path = join(directory, `${name}.md`);
  const text = read(path);
  const match = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text.replaceAll("\r\n", "\n"));
  if (!match) throw new Problem(`${path} must start with settings between "---" lines.`);
  const settings = new Map(
    match[1]!.split("\n").map((line) => {
      const [key = "", ...value] = line.split(":");
      return [key.trim(), value.join(":").trim()];
    }),
  );
  const access = settings.get("access");
  const output = settings.get("output");
  if (access !== "read" && access !== "write") throw new Problem(`${path}: access must be "read" or "write".`);
  if (!output) throw new Problem(`${path}: output must name the document this stage produces.`);
  const inputs = (settings.get("inputs") ?? "").split(",").map((s) => s.trim()).filter(Boolean); // prettier-ignore
  return { name, access, inputs, output, prompt: match[2]!.trim() };
}

/** The full prompt for a new session. */
export function newPrompt(directory: string, stage: Stage, documents: Map<string, string>, note: string | null): string {
  return [
    stage.prompt,
    read(join(directory, "common.md")).trim(),
    ...(note ? [`# Extra guidance for this attempt\n\n${note}`] : []),
    ...stage.inputs.map((name) => `# Input: ${name}\n\n<${name}>\n${documents.get(name) ?? ""}\n</${name}>`),
  ].join("\n\n");
}

/** The prompt for a session that already knows its task. */
export function resumePrompt(note: string | null): string {
  const inspect = "Look at the files as they are now, keep the work that is already done, and finish the rest.";
  return note
    ? `Continue this stage with the guidance below. You may have already started on it. ${inspect} Then give your final result again in full.\n\n${note}`
    : `You were interrupted before giving a result. ${inspect} Then give your final result.`;
}

function read(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch {
    throw new Problem(`Stage file not found: ${path}`);
  }
}
