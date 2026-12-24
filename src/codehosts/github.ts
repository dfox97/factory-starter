import { Problem, type CodeHost } from "../types.ts";

export type GitHubOptions = {
  /** "owner/name" */
  repository: string;
  /** Only for GitHub Enterprise Server, e.g. "https://github.example.com". */
  url?: string;
  /** Only for GitHub Enterprise Server, e.g. "https://github.example.com/api/v3". */
  apiUrl?: string;
};

type Pull = { html_url: string; state: string; merged_at: string | null; head: { ref: string } };
type Repository = { default_branch: string; permissions?: { push?: boolean } };

/** Reads its token from GITHUB_TOKEN. It needs Contents and Pull requests write access. */
export function github(options: GitHubOptions): CodeHost {
  if (!/^[\w.-]+\/[\w.-]+$/.test(options.repository))
    throw new Problem(`GitHub repository must look like "owner/name", not "${options.repository}".`);
  const url = (options.url ?? "https://github.com").replace(/\/$/, "");
  const api = `${(options.apiUrl ?? "https://api.github.com").replace(/\/$/, "")}/repos/${options.repository}`;

  function token(): string {
    const value = process.env.GITHUB_TOKEN;
    if (!value) throw new Problem("Set GITHUB_TOKEN to a token that can write to the repository.");
    return value;
  }

  async function request<T>(path: string, body?: object): Promise<{ status: number; data: T }> {
    const response = await fetch(`${api}${path}`, {
      method: body ? "POST" : "GET",
      headers: {
        authorization: `Bearer ${token()}`,
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        "user-agent": "factory-starter",
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(30_000),
    }).catch((error: Error) => {
      const { cause } = error as { cause?: Error };
      throw new Problem(`Could not reach GitHub: ${cause?.message ?? error.message}`);
    });
    const data = (await response.json().catch(() => ({}))) as T & { message?: string; errors?: { message?: string }[] };
    if (!response.ok && response.status !== 422)
      throw new Problem(`GitHub returned ${response.status} for ${options.repository}: ${data.message ?? "no message"}`);
    return { status: response.status, data };
  }

  async function existing(branch: string): Promise<{ url: string } | undefined> {
    const head = encodeURIComponent(`${options.repository.split("/")[0]}:${branch}`);
    const { data } = await request<Pull[]>(`/pulls?state=all&per_page=100&head=${head}`);
    const pull = Array.isArray(data) ? data.find((p) => p.head.ref === branch) : undefined;
    if (pull && pull.state !== "open" && !pull.merged_at)
      throw new Problem(`The pull request for this run was closed: ${pull.html_url}`);
    return pull && { url: pull.html_url };
  }

  return {
    async doctor() {
      try {
        const { data } = await request<Repository>("");
        const ok = data.permissions?.push === true;
        const detail = ok ? `${options.repository}, can push` : `${options.repository}, but the token cannot push`;
        return [{ name: "GitHub", ok, detail }];
      } catch (error) {
        return [{ name: "GitHub", ok: false, detail: (error as Error).message }];
      }
    },

    // Passed through the environment, so the token is never in a command line or a saved Git config.
    remote: () => ({
      url: `${url}/${options.repository}.git`,
      env: {
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: `http.${url}/.extraheader`,
        GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from(`x-access-token:${token()}`).toString("base64")}`,
      },
    }),

    async openDraft({ branch, title, body }) {
      const found = await existing(branch);
      if (found) return found;
      const { data: repository } = await request<Repository>("");
      const { status, data } = await request<Pull & { message?: string; errors?: { message?: string }[] }>("/pulls", {
        head: branch,
        base: repository.default_branch,
        title,
        body,
        draft: true,
      });
      if (status === 201) return { url: data.html_url };
      // 422 can mean an earlier attempt did create it, even though we never saw the reply.
      const raced = await existing(branch);
      if (raced) return raced;
      const reasons = data.errors?.map((e) => e.message).filter(Boolean).join("; "); // prettier-ignore
      throw new Problem(`GitHub refused the pull request: ${reasons || data.message}`);
    },
  };
}
