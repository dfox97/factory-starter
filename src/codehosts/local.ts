import { access, mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { git } from "../git.ts";
import type { CodeHost, Context } from "../types.ts";

/**
 * Delivers to a Git repository on this machine: pushes the branch there and writes the draft
 * description to a file. For trying the factory out without a GitHub token.
 */
export function local(options: { repository: string }, context: Context): CodeHost {
  const repository = resolve(context.root, options.repository);
  return {
    async doctor() {
      const commit = await git(["-C", repository, "rev-parse", "--short", "HEAD"]).catch(() => undefined);
      const detail = commit ? `${repository} at ${commit}` : `No Git repository with a commit at ${repository}`;
      return [{ name: "Code (local)", ok: Boolean(commit), detail }];
    },
    remote: () => ({ url: repository }),
    async openDraft({ branch, title, body }) {
      const path = join(context.dataDir, "drafts", `${branch.replaceAll("/", "-")}.md`);
      const exists = await access(path).then(() => true, () => false); // prettier-ignore
      if (!exists) {
        await mkdir(join(context.dataDir, "drafts"), { recursive: true });
        await writeFile(path, `# ${title}\n\nBranch \`${branch}\` in ${repository}\n\n${body}\n`);
      }
      return { url: path };
    },
  };
}
