import assert from "node:assert/strict";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { before, describe, it, type TestContext } from "node:test";
import { github } from "../src/codehosts/github.ts";

const TOKEN = "secret-token";
type Request = { method: string; url: string; body: Record<string, unknown> | undefined };

/** A small stand-in for GitHub's API. `create` decides how it answers a new pull request. */
async function server(t: TestContext, options: { pulls?: object[]; create?: (pulls: object[]) => [number, object]; push?: boolean } = {}) {
  const pulls = options.pulls ?? [];
  const requests: Request[] = [];
  const http = createServer(async (request: IncomingMessage, response) => {
    let text = "";
    for await (const chunk of request) text += chunk;
    const { method = "", url = "" } = request;
    requests.push({ method, url, body: text ? JSON.parse(text) : undefined });
    let answer: [number, object] = [404, { message: "Not Found" }];
    if (request.headers.authorization !== `Bearer ${TOKEN}`) answer = [401, { message: "Bad credentials" }];
    else if (method === "GET" && url === "/repos/o/r") answer = [200, { default_branch: "trunk", permissions: { push: options.push ?? true } }];
    else if (method === "GET" && url.startsWith("/repos/o/r/pulls?")) answer = [200, pulls];
    else if (method === "POST" && url === "/repos/o/r/pulls") answer = options.create?.(pulls) ?? [201, { html_url: "https://example.com/pull/1" }];
    response.writeHead(answer[0], { "content-type": "application/json" }).end(JSON.stringify(answer[1]));
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  t.after(() => http.close());
  return { requests, host: github({ repository: "o/r", apiUrl: `http://127.0.0.1:${(http.address() as AddressInfo).port}` }) };
}

const change = { branch: "factory/t-1", title: "T-1: Title", body: "Body" };
const pull = (state = "open") => ({ html_url: "https://example.com/pull/7", state, merged_at: null, head: { ref: change.branch } });

describe("GitHub", () => {
  before(() => {
    process.env.GITHUB_TOKEN = TOKEN;
  });

  it("opens a draft against the default branch", async (t) => {
    const { host, requests } = await server(t);
    assert.deepEqual(await host.openDraft(change), { url: "https://example.com/pull/1" });
    assert.deepEqual(requests.at(-1)!.body, { head: change.branch, base: "trunk", title: change.title, body: "Body", draft: true });
  });

  it("returns the pull request that is already there", async (t) => {
    const { host, requests } = await server(t, { pulls: [pull()] });
    assert.deepEqual(await host.openDraft(change), { url: "https://example.com/pull/7" });
    assert.ok(requests.every((r) => r.method === "GET"));
  });

  it("finds a pull request created by an attempt whose reply was lost", async (t) => {
    const { host } = await server(t, {
      create: (pulls) => {
        pulls.push(pull());
        return [422, { message: "Validation Failed" }];
      },
    });
    assert.deepEqual(await host.openDraft(change), { url: "https://example.com/pull/7" });
  });

  it("explains refusals and does not reopen closed pull requests", async (t) => {
    const refused = await server(t, { create: () => [422, { message: "Validation Failed", errors: [{ message: "Drafts not supported" }] }] });
    await assert.rejects(refused.host.openDraft(change), /Drafts not supported/);
    const closed = await server(t, { pulls: [pull("closed")] });
    await assert.rejects(closed.host.openDraft(change), /was closed/);
  });

  it("reports in doctor whether the token can push", async (t) => {
    assert.equal((await (await server(t)).host.doctor())[0]!.ok, true);
    assert.equal((await (await server(t, { push: false })).host.doctor())[0]!.ok, false);
  });

  it("keeps the token out of the address Git is given", () => {
    const { url, env } = github({ repository: "o/r" }).remote();
    assert.equal(url, "https://github.com/o/r.git");
    const header = env!.GIT_CONFIG_VALUE_0!.split(" ").at(-1)!;
    assert.equal(Buffer.from(header, "base64").toString(), `x-access-token:${TOKEN}`);
  });

  it("rejects a repository that is not owner/name", () => {
    assert.throws(() => github({ repository: "https://github.com/o/r" }), /owner\/name/);
  });
});
