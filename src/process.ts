import { execFileSync, spawn } from "node:child_process";
import { closeSync, openSync, readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { Problem } from "./types.ts";

/** A PID alone can be reused by another program, so it is always paired with its start time. */
export type ProcessRef = { pid: number; started: string };

const POLL_MS = 100;
const STOP_GRACE_MS = 5_000;

/** Identifies the running process with this PID, or undefined if there is none. */
export function identify(pid: number): string | undefined {
  try {
    if (process.platform === "linux") {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      // The program name is in brackets and may contain spaces; fixed fields follow it.
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      if (fields[0] === "Z") return undefined;
      const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
      return `${boot}:${fields[19]}`;
    }
    const line = execFileSync("ps", ["-o", "stat=", "-o", "lstart=", "-p", String(pid)], {
      encoding: "utf8",
      env: { ...process.env, LC_ALL: "C" },
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const [state = "", ...started] = line.split(/\s+/);
    return !line || state.startsWith("Z") ? undefined : started.join(" ");
  } catch {
    return undefined;
  }
}

export function isAlive(ref: ProcessRef): boolean {
  return identify(ref.pid) === ref.started;
}

export function self(): ProcessRef {
  return { pid: process.pid, started: identify(process.pid) ?? "" };
}

/**
 * Starts a program in its own process group, printing straight to a log file so its output
 * survives the factory dying. The program gets its input only after `onStarted` has saved the
 * PID. If the factory dies in between, it sees empty input, and must take that as a sign to stop.
 */
export async function launch(
  command: { file: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv; input: string },
  log: string,
  onStarted: (ref: ProcessRef) => void,
): Promise<void> {
  const output = openSync(log, "w", 0o600);
  try {
    const child = spawn(command.file, command.args, {
      cwd: command.cwd,
      env: command.env,
      detached: true,
      stdio: ["pipe", output, output],
    });
    await new Promise<void>((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", (error) => reject(new Problem(`Could not start ${command.file}: ${error.message}`)));
    });
    child.stdin!.on("error", () => {}); // It may exit without reading its input.
    onStarted({ pid: child.pid!, started: identify(child.pid!) ?? "exited" });
    child.stdin!.end(command.input);
  } finally {
    closeSync(output);
  }
}

/** Waits for a process, including one started by an earlier factory process. */
export async function waitForExit(ref: ProcessRef, deadline: number): Promise<"exited" | "timeout"> {
  let seen = false;
  while (isAlive(ref)) {
    seen = true;
    if (Date.now() > deadline) return "timeout";
    await sleep(POLL_MS);
  }
  if (seen) signal(ref.pid, "SIGKILL"); // Clear up anything it left running in its group.
  return "exited";
}

/** Stops a process and its group, and only returns once it is confirmed dead. */
export async function stop(ref: ProcessRef): Promise<void> {
  if (!isAlive(ref)) return;
  signal(ref.pid, "SIGTERM");
  if ((await waitForExit(ref, Date.now() + STOP_GRACE_MS)) === "exited") return;
  signal(ref.pid, "SIGKILL");
  if ((await waitForExit(ref, Date.now() + STOP_GRACE_MS)) === "timeout")
    throw new Problem(`Process ${ref.pid} will not stop. Stop it yourself, then try again.`);
}

function signal(pid: number, name: "SIGTERM" | "SIGKILL"): void {
  try {
    process.kill(-pid, name);
  } catch {
    // The group has already gone.
  }
}

const SAFE_ENV = [
  "PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_", "TERM", "TMPDIR", "TZ", "XDG_",
  "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy",
  "NODE_EXTRA_CA_CERTS", "NODE_USE_ENV_PROXY", "SSL_CERT_FILE", "SSL_CERT_DIR",
]; // prettier-ignore

/** Agents and checks get an allowlist, so the factory's own tokens never reach them. */
export function safeEnv(extra: string[] = []): NodeJS.ProcessEnv {
  return pickEnv([...SAFE_ENV, ...extra]);
}

/** The variables with these names. A name ending in _ is a prefix. */
export function pickEnv(names: string[]): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(process.env).filter(([name]) =>
      names.some((entry) => (entry.endsWith("_") ? name.startsWith(entry) : name === entry)),
    ),
  );
}
