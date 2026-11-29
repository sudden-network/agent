import fs from 'node:fs';
import path from 'node:path';
import type { ExecOptions } from '@actions/exec';

const homeMock = fs.mkdtempSync(path.join(process.cwd(), '.workflow-session-test-'));
const contextMock = { eventName: 'schedule', payload: {} };
const downloadLatestArtifactMock = jest.fn();
const getWorkflowSessionScopeMock = jest.fn().mockReturnValue({ name: 'session-artifact' });
const uploadWorkflowSessionMock = jest.fn();
const runCommandMock = jest.fn();
const setOutputMock = jest.fn();
const sessionId = '01234567-89ab-4def-8123-456789abcdef';
const rollout = path.join('2026', '01', '01', `rollout-2026-01-01T00-00-00-${sessionId}.jsonl`);
const sessions = path.join(homeMock, '.codex', 'sessions');

jest.mock('os', () => ({ ...jest.requireActual('os'), homedir: () => homeMock, tmpdir: () => homeMock }));
jest.mock('@actions/github', () => ({ context: contextMock }));
jest.mock('@actions/core', () => ({
  ...jest.requireActual('@actions/core'),
  info: jest.fn(),
  setOutput: setOutputMock,
}));
jest.mock('../../github/artifacts', () => ({
  downloadLatestArtifact: downloadLatestArtifactMock,
  getWorkflowSessionScope: getWorkflowSessionScopeMock,
  uploadWorkflowSession: uploadWorkflowSessionMock,
}));
jest.mock('../../exec', () => ({ runCommand: runCommandMock }));

import { bootstrap, run } from './codex';

function writeRollout(root: string) {
  const filePath = path.join(root, rollout);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, '{}\n');

  return filePath;
}

describe('Codex workflow sessions', () => {
  beforeEach(() => {
    jest.replaceProperty(process, 'env', {
      ...process.env,
      INPUT_RESUME: 'true',
      INPUT_CODEX_WORKSPACE_WRITE: 'true',
      INPUT_AGENT_API_KEY: 'test-api-key',
    });
    contextMock.eventName = 'schedule';
  });

  afterEach(() => {
    jest.clearAllMocks();
    jest.restoreAllMocks();
    fs.rmSync(path.join(homeMock, '.codex'), { recursive: true, force: true });
  });

  afterAll(() => fs.rmSync(homeMock, { recursive: true, force: true }));

  it('restores the exact rollout from a trusted prior artifact', async () => {
    contextMock.eventName = 'workflow_dispatch';
    process.env.INPUT_CODEX_SESSION_ID = sessionId;
    downloadLatestArtifactMock.mockImplementationOnce(async (destination: string) => {
      writeRollout(destination);
      return { id: 42 };
    });

    await expect(bootstrap({ mcpServers: [] })).resolves.toEqual({ resumed: true, restoredSessionId: sessionId });
    expect(fs.readFileSync(path.join(sessions, rollout), 'utf8')).toBe('{}\n');
  });

  it('fails when the requested session has no trusted artifact', async () => {
    process.env.INPUT_CODEX_SESSION_ID = sessionId;
    downloadLatestArtifactMock.mockResolvedValueOnce(null);

    await expect(bootstrap({ mcpServers: [] })).rejects.toThrow('No trusted artifact was found');
  });

  it('fails when the latest trusted artifact names a different session', async () => {
    process.env.INPUT_CODEX_SESSION_ID = 'bbbbbbbb-aaaa-4000-8000-111111111111';
    downloadLatestArtifactMock.mockImplementationOnce(async (destination: string) => {
      writeRollout(destination);
      return { id: 42 };
    });

    await expect(bootstrap({ mcpServers: [] })).rejects.toThrow('does not match the requested session');
  });

  it('emits artifact receipts only after uploading the reported session rollout', async () => {
    const filePath = writeRollout(sessions);
    runCommandMock.mockImplementationOnce(async (_command: string, args: string[], options: ExecOptions) => {
      expect(args.slice(-3)).toEqual(['resume', sessionId, '-']);
      expect(options.input?.toString()).toBe('current instructions');
      options.listeners?.stdline?.(JSON.stringify({ type: 'thread.started', thread_id: sessionId }));
    });
    uploadWorkflowSessionMock.mockImplementationOnce(async () => {
      expect(setOutputMock.mock.calls).toEqual([['codex_session_id', sessionId]]);
      return { id: 42, name: 'session-artifact' };
    });

    await run('current instructions', { resumed: true, restoredSessionId: sessionId });

    expect(uploadWorkflowSessionMock).toHaveBeenCalledWith(sessions, filePath);
    expect(setOutputMock.mock.calls).toEqual([
      ['codex_session_id', sessionId],
      ['codex_session_artifact_id', 42],
      ['codex_session_artifact_name', 'session-artifact'],
    ]);
  });
});
