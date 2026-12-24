import { claude } from "./agents/claude.ts";
import { github } from "./codehosts/github.ts";
import { local } from "./codehosts/local.ts";
import { devcontainer } from "./environments/devcontainer.ts";
import { host } from "./environments/host.ts";
import { file } from "./trackers/file.ts";

/**
 * Everything the settings file can `use`. To add one, write a file that returns the matching
 * interface from types.ts and list it here. Its options are then type-checked in the settings.
 */
export const agents = { claude };
export const trackers = { file };
export const codeHosts = { github, local };
export const environments = { devcontainer, host };

type Choice<Registry> = {
  [Name in keyof Registry]: { use: Name } & (Registry[Name] extends () => unknown
    ? unknown
    : Registry[Name] extends (options: infer Options, ...rest: never[]) => unknown
      ? Options
      : never);
}[keyof Registry];

export type AgentChoice = Choice<typeof agents>;
export type TrackerChoice = Choice<typeof trackers>;
export type CodeHostChoice = Choice<typeof codeHosts>;
export type EnvironmentChoice = Choice<typeof environments>;
