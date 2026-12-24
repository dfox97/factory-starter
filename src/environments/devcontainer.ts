import { execFile } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { pickEnv, safeEnv } from "../process.ts";
import { Problem, type Check, type Environment, type Place } from "../types.ts";

export type DevcontainerOptions = {
  /** Which devcontainer.json to use, relative to the repository. Leave out to find it the usual way. */
  config?: string;
  /** Dev container features to add, such as an agent that your team's container does not include. */
  features?: Record<string, object>;
  /** Variables from this machine that devcontainer.json may read with ${localEnv:NAME}. */
  env?: string[];
  /** Path to the Dev Container CLI, if `devcontainer` is not on your PATH. */
  command?: string;
};

const START_LIMIT_MS = 30 * 60_000;
const LABEL = "factory.run";
/** Set on everything started here and inherited by whatever that starts, so it can all be found again. */
const MARK = "FACTORY_RUN";

/**
 * Reads NAME=value lines up to an empty one, then becomes the program. Credentials travel this way
 * so they are never on a command line or on disk. Without input, the program never starts.
 */
const ENTER = 'while IFS= read -r line; do [ -n "$line" ] || exec "$@"; export "$line"; done; exit 1';

/**
 * Asks everything with the mark to stop, then insists. Fails if anything is still there after 5 seconds.
 * It must run as the agent's own user: even root in a container cannot see the marks of other users.
 * So a program the agent started with sudo is only stopped when the run ends.
 */
const STOP = `
i=0
while [ $i -lt 25 ]; do
  found=$(grep -l '${MARK}=' /proc/[0-9]*/environ 2>/dev/null)
  [ -n "$found" ] || exit 0
  [ $i -lt 15 ] && signal=TERM || signal=KILL
  for file in $found; do pid=\${file#/proc/}; kill -$signal "\${pid%/environ}" 2>/dev/null; done
  sleep 0.2
  i=$((i + 1))
done
exit 1`;

/**
 * Runs agents and checks in the repository's own dev container, one container per run. Stopping the
 * `devcontainer exec` on this machine leaves its program running inside, so `stop` works from inside.
 */
export function devcontainer(options: DevcontainerOptions): Environment {
  const cli = options.command ?? "devcontainer";
  const project = (place: Place) => `factory-${place.id}`;
  const label = (place: Place) => `${LABEL}=${place.id}`;
  // Without its own project name, Compose would treat every run's containers as the same ones.
  const env = (place?: Place) => ({
    ...safeEnv(["DOCKER_", ...(options.env ?? [])]),
    ...(place ? { COMPOSE_PROJECT_NAME: project(place) } : {}),
  });
  const target = (place: Place) => [
    "--workspace-folder", place.files,
    "--id-label", label(place),
    ...(options.config ? ["--config", join(place.files, options.config)] : []),
  ]; // prettier-ignore

  async function run(file: string, args: string[], place?: Place, timeout = 60_000): Promise<string> {
    try {
      return (await promisify(execFile)(file, args, { env: env(place), timeout, maxBuffer: 64 * 1024 * 1024 })).stdout.trim();
    } catch (error) {
      const { stderr, message } = error as Error & { stderr?: string };
      throw new Problem(`${file} ${args[0]} failed: ${place ? explain(stderr || message, place) : stderr || message}`);
    }
  }
  const containers = async (place: Place, ...filters: string[]) =>
    (await run("docker", ["ps", "--quiet", "--filter", `label=${label(place)}`, ...filters])).split("\n").filter(Boolean);

  async function stop(place: Place): Promise<void> {
    if (!(await containers(place)).length) return;
    await run(cli, ["exec", ...target(place), "sh", "-c", STOP], place).catch((error: Error) => {
      throw new Problem(`Something in the dev container will not stop. ${error.message}`);
    });
  }

  return {
    onThisMachine: false,

    async doctor(): Promise<Check[]> {
      const check = async (name: string, file: string, args: string[], missing: string): Promise<Check> =>
        run(file, args).then(
          (version) => ({ name, ok: true, detail: version }),
          () => ({ name, ok: false, detail: missing }),
        );
      return Promise.all([
        check("Dev container", cli, ["--version"], `Could not run "${cli}". Install it with: npm install -g @devcontainers/cli`),
        check("Docker", "docker", ["info", "--format", "{{.ServerVersion}}"], "Docker is not installed or not running"),
      ]);
    },

    async start(place) {
      if (!(await containers(place)).length) {
        const features = options.features ? ["--additional-features", JSON.stringify(options.features)] : [];
        await run(cli, ["up", ...target(place), ...features], place, START_LIMIT_MS);
        await checkUser(place);
      }
      await stop(place);
    },

    command(place, program) {
      // A path on this machine, such as a settings folder, means nothing inside the container.
      const passed = Object.entries(pickEnv(program.env)).filter(([, value]) => !(isAbsolute(value!) && existsSync(value!)));
      const unusable = passed.find(([, value]) => value!.includes("\n"));
      if (unusable) throw new Problem(`${unusable[0]} has more than one line, so it cannot be passed to the dev container.`);
      return {
        file: cli,
        args: [
          "exec", ...target(place), "--remote-env", `${MARK}=${place.id}`,
          "sh", "-c", ENTER, "sh", program.file, ...program.args,
        ],
        env: env(place),
        input: `${passed.map(([name, value]) => `${name}=${value}\n`).join("")}\n${program.input}`,
      }; // prettier-ignore
    },

    stop,

    async remove(place) {
      const ids = await containers(place, "--all");
      if (!ids.length) return;
      const used = await run("docker", ["inspect", "--format", "{{.Config.Image}}", ...ids]);
      await run("docker", ["rm", "--force", "--volumes", ...ids]);
      // Any side services, such as a database, when the dev container uses Compose.
      await run("docker", ["compose", "--project-name", project(place), "down", "--volumes"]).catch(() => {});
      // Images built for this run alone. Docker keeps their layers cached, so the next run is still quick.
      const composed = await run("docker", ["images", "--format", "{{.Repository}}", "--filter", `reference=${project(place)}-*`]);
      const built = used.split("\n").filter((image) => image.startsWith("vsc-"));
      const images = [...built, ...built.map((image) => image.replace(/-uid$/, "")), ...composed.split("\n")];
      for (const image of new Set(images.filter(Boolean))) await run("docker", ["image", "rm", image]).catch(() => {});
    },
  };

  /** Building prints thousands of lines and ends with a stack trace, so pick out the errors and keep the rest. */
  function explain(output: string, place: Place): string {
    const log = join(place.files, "../devcontainer.log");
    writeFileSync(log, output, { mode: 0o600 });
    const errors = output.split("\n").filter((line) => /error/i.test(line) && !/^\s+at |Command failed/.test(line));
    const lines = new Set(errors.map((line) => line.replace(/^\[[^\]]*Z\] |^(#\d+ )?[\d.]+ /g, "").trim().slice(0, 300)));
    return `${[...lines].slice(0, 6).join("\n") || output.trim().slice(-500)}\nFull log: ${log}`;
  }

  /** Files made by another user could not be checkpointed or cleaned up from outside. */
  async function checkUser(place: Place): Promise<void> {
    if (process.platform !== "linux") return; // Elsewhere, Docker makes shared files yours.
    const user = await run(cli, ["exec", ...target(place), "id", "-u"], place);
    if (Number(user) === process.getuid!()) return;
    if ((await run("docker", ["info", "--format", "{{.SecurityOptions}}"])).includes("rootless")) return;
    throw new Problem(
      `The dev container runs as user ${user}, but your files belong to user ${process.getuid!()}. ` +
        'Set "remoteUser" in devcontainer.json to a user that is not root.',
    );
  }
}
