import { access, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Problem, type Context, type Tracker } from "../types.ts";

/** Tickets as Markdown files: tickets/DEMO-1.md, with the title as its first heading. */
export function file(options: { path: string }, context: Context): Tracker {
  const directory = resolve(context.root, options.path);
  return {
    async doctor() {
      const ok = await access(directory).then(() => true, () => false); // prettier-ignore
      return [{ name: "Tickets", ok, detail: ok ? directory : `Folder not found: ${directory}` }];
    },
    async ticket(key) {
      const path = resolve(directory, `${key}.md`);
      const text = await readFile(path, "utf8").catch(() => {
        throw new Problem(`No ticket file at ${path}.`);
      });
      const title = /^#\s+(.+)$/m.exec(text);
      if (!title) throw new Problem(`${path} needs a title line, such as "# Add a search box".`);
      return { key, title: title[1]!.trim(), body: text.replace(title[0], "").trim() };
    },
  };
}
