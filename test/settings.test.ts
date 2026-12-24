import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { claude } from "../src/agents/claude.ts";
import shipped from "../factory.config.ts";
import { loadConfig, stageAgent, type StageConfig } from "../src/config.ts";

const root = join(import.meta.dirname, "..");

function load(t: TestContext, change: object) {
  const dir = mkdtempSync(join(tmpdir(), "factory-settings-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "settings.ts");
  writeFileSync(file, `export default ${JSON.stringify({ ...shipped, stages: join(root, "stages"), ...change })};`);
  return loadConfig(file);
}
const workflow = (...stages: StageConfig[]) => ({ workflows: { feature: stages } });

describe("settings", () => {
  it("loads the settings that ship with the factory", async () => {
    const { context } = await loadConfig(join(root, "factory.config.ts"));
    assert.equal(context.root, root);
    assert.ok(!context.dataDir.includes("~"));
  });

  it("explains mistakes that types cannot catch at run time", async (t) => {
    await assert.rejects(load(t, { tracker: { use: "trello" } }), /tracker "trello" is not one of: file/);
    await assert.rejects(load(t, { agent: { use: "toString" } }), /not one of: claude/);
    await assert.rejects(load(t, { checks: [] }), /at least one command/);
    await assert.rejects(load(t, workflow({ stage: "nope" })), /Stage file not found/);
    await assert.rejects(load(t, workflow({ stage: "implement" })), /produced its input "plan"/);
    await assert.rejects(load(t, workflow({ stage: "check", fixWith: "implement" })), /must name a stage before/);
    await assert.rejects(load(t, workflow({ stage: "plan" }, { stage: "implement" }, { stage: "draft-pr" })), /only checked code/);
  });

  it("lets a stage override just the model", () => {
    assert.deepEqual(stageAgent({ use: "claude", model: "opus", allow: ["x"] }, { model: "haiku" }), { use: "claude", model: "haiku", allow: ["x"] });
  });
});

describe("reading Claude Code's output", () => {
  const agent = claude({});
  const result = (extra: object) => JSON.stringify({ type: "result", is_error: false, ...extra });
  const structured_output = { outcome: "done", output: "a", summary: "b" };

  it("finds the result among other lines", () => {
    assert.deepEqual(agent.parse(`{"type":"system"}\nwarning\n${result({ structured_output })}\n`).result, structured_output);
  });

  it("has no result when killed part-way, failed, or badly shaped", () => {
    assert.equal(agent.parse(result({ structured_output }).slice(0, -10)).result, undefined);
    assert.equal(agent.parse("").error, "It stopped without giving a result.");
    assert.equal(agent.parse(result({ is_error: true, errors: ["Rate limited"], structured_output })).error, "Rate limited");
    assert.equal(agent.parse(result({ structured_output: { outcome: "maybe" } })).result, undefined);
  });

  it("recognises a missing session", () => {
    assert.equal(agent.parse("No conversation found with session ID: 1").sessionMissing, true);
  });
});
