import { exec, getExecOutput } from '@actions/exec';
import type { ExecListeners, ExecOptions } from '@actions/exec';

type StreamMode = 'stdout' | 'stderr' | 'both' | 'none';

const buildCommandError = (
  command: string,
  args: string[],
  stdout: string,
  stderr: string,
  exitCode: number,
): string => {
  const trimmedStdout = stdout.trim();
  const trimmedStderr = stderr.trim();
  const details = [trimmedStdout, trimmedStderr].filter(Boolean).join('\n\n');
  const base = `Command failed: ${[command, ...args].join(' ')}`;
  return details ? `${base}\n\n${details}` : `${base} (exit code ${exitCode})`;
};

const buildListeners = (stream: StreamMode): ExecListeners => {
  return {
    stdout: ['stdout', 'both'].includes(stream) ? (data) => process.stdout.write(data) : undefined,
    stderr: ['stderr', 'both'].includes(stream) ? (data) => process.stderr.write(data) : undefined,
  };
};

export const runCommand = async (
  command: string,
  args: string[],
  options: ExecOptions = {},
  stream: StreamMode = 'both',
): Promise<void> => {
  const execOptions = {
    ...options,
    ignoreReturnCode: true,
    silent: true,
    listeners: { ...options.listeners, ...buildListeners(stream) },
  };

  if (stream === 'none') {
    const exitCode = await exec(command, args, execOptions);
    if (exitCode !== 0) throw new Error(`${command} failed with exit code ${exitCode}.`);
    return;
  }

  const result = await getExecOutput(command, args, execOptions);

  if (result.exitCode !== 0) {
    throw new Error(buildCommandError(command, args, result.stdout, result.stderr, result.exitCode));
  }
};
