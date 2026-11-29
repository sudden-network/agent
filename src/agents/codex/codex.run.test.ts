import type { ExecOptions } from '@actions/exec';

const defaultInputs = {
  sudo: false,
  githubToken: 'token',
  model: undefined as string | undefined,
  codexWorkspaceWrite: false,
  codexNetworkAccess: false,
  codexSessionId: undefined as string | undefined,
  codexOutputSchema: undefined as string | undefined,
  codexOutputFile: undefined as string | undefined,
};
const inputsMock = { ...defaultInputs };
const runCommandMock = jest.fn().mockResolvedValue(undefined);
const setOutputMock = jest.fn();
const sessionId = '01234567-89ab-4def-8123-456789abcdef';

jest.mock('@actions/core', () => ({
  ...jest.requireActual('@actions/core'),
  setOutput: setOutputMock,
}));

jest.mock('../../github/input', () => ({
  inputs: inputsMock,
}));

jest.mock('../../exec', () => ({
  runCommand: runCommandMock,
}));

import { run } from './codex';

const emitThreadStarted = (id = sessionId) => {
  runCommandMock.mockImplementation(async (_command: string, _args: string[], options: ExecOptions) => {
    options.listeners?.stdline?.('diagnostic');
    options.listeners?.stdline?.(JSON.stringify({ type: 'item.completed', thread_id: id }));
    options.listeners?.stdline?.(JSON.stringify({ type: 'thread.started', thread_id: id }));
  });
};

describe('codex run', () => {
  afterEach(() => {
    runCommandMock.mockReset().mockResolvedValue(undefined);
    setOutputMock.mockClear();
    Object.assign(inputsMock, defaultInputs);
    jest.restoreAllMocks();
  });

  it('passes GITHUB_TOKEN when sudo', async () => {
    inputsMock.sudo = true;

    await run('prompt');

    const options = runCommandMock.mock.calls[0][2];
    expect(options.env).toEqual(expect.objectContaining({
      GITHUB_TOKEN: 'token',
    }));
  });

  it('does not pass GITHUB_TOKEN when not sudo', async () => {
    inputsMock.sudo = false;

    await run('prompt');

    const options = runCommandMock.mock.calls[0][2];
    expect(options.env).toBeUndefined();
  });

  it('passes model config', async () => {
    inputsMock.model = 'gpt-6.1-sol/high/fast';

    await run('prompt');

    const args = runCommandMock.mock.calls[0][1];
    expect(args).toEqual(expect.arrayContaining([
      '--model=gpt-6.1-sol',
      '--config=model_reasoning_effort=high',
      '--config=service_tier=fast',
    ]));
  });

  it('starts a new workspace session and quietly emits the thread ID', async () => {
    inputsMock.codexWorkspaceWrite = true;
    emitThreadStarted();

    await run('current prompt');

    const [, args, options, stream] = runCommandMock.mock.calls[0];
    expect(args).toEqual([
      'exec', '--sandbox=workspace-write', '--config=sandbox_workspace_write.network_access=false',
      '--config=sandbox_workspace_write.exclude_tmpdir_env_var=true', '--config=sandbox_workspace_write.exclude_slash_tmp=true',
      '--json', '--skip-git-repo-check', '-',
    ]);
    expect(options.input.toString()).toBe('current prompt');
    expect(stream).toBe('none');
    expect(setOutputMock).toHaveBeenCalledTimes(1);
    expect(setOutputMock).toHaveBeenCalledWith('codex_session_id', sessionId);
  });

  it('resumes a specific session with the current full prompt from stdin', async () => {
    inputsMock.codexSessionId = sessionId;
    emitThreadStarted();

    await run('new instructions');

    const [, args, options] = runCommandMock.mock.calls[0];
    expect(args.slice(-3)).toEqual(['resume', sessionId, '-']);
    expect(options.input.toString()).toBe('new instructions');
  });

  it('rejects an unexpected thread ID during exact resume', async () => {
    inputsMock.codexSessionId = sessionId;
    emitThreadStarted('01234567-89ab-4def-8123-0123456789ab');

    await expect(run('current prompt')).rejects.toThrow('Codex did not report the expected session ID.');
    expect(setOutputMock).not.toHaveBeenCalled();
  });

  it('passes the paired structured output flags for absolute runner temp paths', async () => {
    jest.replaceProperty(process, 'env', { ...process.env, RUNNER_TEMP: '/runner/temp' });
    inputsMock.codexOutputSchema = '/runner/temp/schema.json';
    inputsMock.codexOutputFile = '/runner/temp/result.json';
    emitThreadStarted();

    await run('current prompt');

    const [, args] = runCommandMock.mock.calls[0];
    expect(args).toEqual(expect.arrayContaining([
      '--output-schema', '/runner/temp/schema.json', '--output-last-message', '/runner/temp/result.json',
    ]));
  });

  it('rejects a structured output path outside the workspace and runner temp', async () => {
    inputsMock.codexOutputSchema = 'schema.json';
    inputsMock.codexOutputFile = '../result.json';

    await expect(run('current prompt')).rejects.toThrow('must be within the workspace or runner temp');
    expect(runCommandMock).not.toHaveBeenCalled();
  });

  it('rejects an incomplete structured output configuration', async () => {
    inputsMock.codexOutputSchema = 'schema.json';

    await expect(run('current prompt')).rejects.toThrow('Set both');
    expect(runCommandMock).not.toHaveBeenCalled();
  });

  it('allows network and AWS session credentials without forwarding GitHub credentials or other secrets', async () => {
    jest.replaceProperty(process, 'env', {
      ...process.env,
      PATH: '/usr/bin',
      TMPDIR: '/workspace/scratch',
      AWS_ACCESS_KEY_ID: 'test-key',
      AWS_SECRET_ACCESS_KEY: 'test-secret',
      AWS_SESSION_TOKEN: 'test-session',
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'test-oidc-token',
      INPUT_WORKFLOW_GITHUB_TOKEN: 'test-action-token',
      GITHUB_TOKEN: 'test-github-token',
      OTHER_SECRET: 'test-private-value',
    });
    inputsMock.codexWorkspaceWrite = true;
    inputsMock.codexNetworkAccess = true;
    emitThreadStarted();

    await run('current prompt');

    const [, args, options] = runCommandMock.mock.calls[0];
    expect(args).toContain('--config=sandbox_workspace_write.network_access=true');
    expect(options.env).toEqual(expect.objectContaining({
      PATH: '/usr/bin', TMPDIR: '/workspace/scratch', AWS_ACCESS_KEY_ID: 'test-key',
      AWS_SECRET_ACCESS_KEY: 'test-secret', AWS_SESSION_TOKEN: 'test-session',
    }));
    for (const key of ['ACTIONS_ID_TOKEN_REQUEST_TOKEN', 'INPUT_WORKFLOW_GITHUB_TOKEN', 'GITHUB_TOKEN', 'OTHER_SECRET']) {
      expect(options.env).not.toHaveProperty(key);
    }
  });
});
