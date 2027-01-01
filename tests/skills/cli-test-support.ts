import { spawnSync } from "node:child_process";

interface RunOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  input?: string;
  allowFailure?: boolean;
}

export function run(command: string, args: readonly string[], options: RunOptions = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd,
    env: options.env,
    input: options.input,
    encoding: "utf8",
  });
  if (result.error) throw result.error;
  // A failed launch or a signal is not a CLI rejection.
  if (result.status === null || (!options.allowFailure && result.status !== 0)) {
    throw new Error(
      `${command} ${args.join(" ")} failed (${result.signal ?? result.status})` +
        `\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
    );
  }
  return result;
}
