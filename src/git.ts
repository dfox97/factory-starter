import { execFile } from "node:child_process";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { Problem } from "./types.ts";

const run = promisify(execFile);
const FACTORY = { GIT_AUTHOR_NAME: "Factory", GIT_AUTHOR_EMAIL: "factory@localhost" };
const FACTORY_IDENTITY = {
  ...FACTORY,
  GIT_COMMITTER_NAME: FACTORY.GIT_AUTHOR_NAME,
  GIT_COMMITTER_EMAIL: FACTORY.GIT_AUTHOR_EMAIL,
};

export async function git(args: string[], env: Record<string, string> = {}): Promise<string> {
  // Ignore an outer repository's settings, for example when run from a git hook.
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !/^GIT_(DIR|WORK_TREE|INDEX_FILE|PREFIX)$/.test(name)),
  );
  try {
    const { stdout } = await run("git", args, {
      env: { ...inherited, GIT_TERMINAL_PROMPT: "0", ...env },
      maxBuffer: 64 * 1024 * 1024,
    });
    return stdout.trim();
  } catch (error) {
    const { stderr, message } = error as Error & { stderr?: string };
    const command = args.find((arg) => /^[a-z][a-z-]+$/.test(arg)) ?? "";
    throw new Problem(`git ${command} failed: ${(stderr || message).trim().slice(-600)}`);
  }
}

/**
 * One run's code. Agents work in `files`, which has its own ordinary `.git` for tools that need
 * one. The factory keeps its checkpoints in a separate repository, so nothing an agent does to
 * its copy (commits, config, hooks) affects what is saved, restored or pushed.
 */
export class Workspace {
  readonly files: string;
  private readonly repo: string;

  constructor(directory: string) {
    this.files = join(directory, "workspace");
    this.repo = join(directory, "checkpoints.git");
  }

  private git(args: string[], env?: Record<string, string>) {
    const own = ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false"];
    return git([...own, `--git-dir=${this.repo}`, `--work-tree=${this.files}`, ...args], env);
  }

  /** Safe to repeat: a half-finished copy is replaced. Returns the starting commit. */
  async prepare(remote: { url: string; env?: Record<string, string> }, branch: string): Promise<string> {
    await rm(this.repo, { recursive: true, force: true });
    await rm(this.files, { recursive: true, force: true });
    await mkdir(join(this.repo, ".."), { recursive: true, mode: 0o700 });
    await git(["clone", "--quiet", "--bare", "--single-branch", "--no-hardlinks", remote.url, this.repo], remote.env);
    await git([`--git-dir=${this.repo}`, "config", "core.bare", "false"]);
    const base = await git([`--git-dir=${this.repo}`, "rev-parse", "--verify", "HEAD^{commit}"]);
    await git([`--git-dir=${this.repo}`, "update-ref", `refs/heads/${branch}`, base]);
    await git([`--git-dir=${this.repo}`, "symbolic-ref", "HEAD", `refs/heads/${branch}`]);
    await git(["clone", "--quiet", "--no-hardlinks", this.repo, this.files]);
    await git(["-C", this.files, "remote", "remove", "origin"]);
    await this.git(["reset", "--quiet"]);
    return base;
  }

  head(): Promise<string> {
    return this.git(["rev-parse", "HEAD"]);
  }

  /** Saves every file that is not ignored. Returns the current commit if nothing changed. */
  async checkpoint(message: string): Promise<string> {
    await this.git(["add", "--all"]);
    if (await this.git(["status", "--porcelain"])) {
      await this.git(["commit", "--quiet", "--no-verify", "-m", message], FACTORY_IDENTITY);
    }
    return this.head();
  }

  /** Puts files back to a checkpoint. Ignored files such as node_modules are left alone. */
  async restore(commit: string): Promise<void> {
    await this.git(["reset", "--quiet", "--hard", commit]);
    await this.git(["clean", "--quiet", "-fd"]);
  }

  /** Removes ignored files too, leaving only what would be delivered. */
  async removeIgnored(): Promise<void> {
    await this.git(["clean", "--quiet", "-fdx"]);
  }

  /** Like restore, but keeps what is thrown away under refs/factory/discarded in case it is wanted. */
  async rollBack(commit: string): Promise<void> {
    const discarded = await this.checkpoint("Discarded by rollback");
    if (discarded !== commit) await this.git(["update-ref", `refs/factory/discarded/${Date.now()}`, discarded]);
    await this.restore(commit);
  }

  async sameFiles(a: string, b: string): Promise<boolean> {
    return (await this.git(["rev-parse", `${a}^{tree}`])) === (await this.git(["rev-parse", `${b}^{tree}`]));
  }

  /** One commit with the final files, so checkpoints stay private. Uses your git identity if set. */
  async squash(base: string, head: string, message: string): Promise<string> {
    const identity = (await hasIdentity()) ? {} : FACTORY_IDENTITY;
    return this.git(["commit-tree", `${head}^{tree}`, "-p", base, "-m", message], identity);
  }

  /** Replaces what this run pushed before, for example before a rollback, but never anyone else's work. */
  async push(remote: { url: string; env?: Record<string, string> }, commit: string, branch: string): Promise<void> {
    const ref = `refs/heads/${branch}`;
    const [there = ""] = (await this.git(["ls-remote", remote.url, ref], remote.env)).split("\t");
    // Nothing is ever fetched, so a commit this repository does not have was made by someone else.
    const known = !there || (await this.git(["cat-file", "-e", there]).then(() => true, () => false)); // prettier-ignore
    if (!known) throw new Problem(`Someone else has changed the branch ${branch}, so it was left alone.`);
    await this.git(["push", "--quiet", `--force-with-lease=${ref}:${there}`, remote.url, `${commit}:${ref}`], remote.env);
  }
}

export async function hasIdentity(): Promise<boolean> {
  try {
    return Boolean(await git(["config", "--global", "user.email"]));
  } catch {
    return false;
  }
}
