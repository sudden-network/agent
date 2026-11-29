const listArtifactsMock = jest.fn();
const getWorkflowRunMock = jest.fn();
const downloadArtifactMock = jest.fn();
const contextMock = {
  repo: { owner: 'owner', repo: 'repo' },
  workflow: 'Recurring workflow',
  job: 'review',
  ref: 'refs/heads/main',
  runId: 42,
};

jest.mock('@actions/github', () => ({ context: contextMock }));
jest.mock('@actions/artifact', () => ({ DefaultArtifactClient: class {
  downloadArtifact = downloadArtifactMock;
} }));
jest.mock('./octokit', () => ({ getOctokit: () => ({ rest: { actions: {
  listArtifactsForRepo: listArtifactsMock,
  getWorkflowRun: getWorkflowRunMock,
} } }) }));

import { downloadLatestArtifact, getWorkflowSessionScope, normalizeName } from './artifacts';

describe('normalizeName', () => {
  it('trims whitespace', () => {
    expect(normalizeName('  foo bar  ')).toBe('foo bar');
  });

  it('replaces artifact-unsafe characters with hyphens', () => {
    expect(normalizeName('a"b:c<d>e|f*g?h\\i/j\r\nk')).toBe('a-b-c-d-e-f-g-h-i-j-k');
  });

  it('preserves allowed characters', () => {
    expect(normalizeName('foo_bar')).toBe('foo_bar');
    expect(normalizeName('foo.bar-baz')).toBe('foo.bar-baz');
  });
});

describe('workflow session artifacts', () => {
  beforeEach(() => {
    jest.replaceProperty(process, 'env', {
      ...process.env,
      GITHUB_WORKFLOW_REF: 'owner/repo/.github/workflows/recurring.yml@refs/heads/main',
      INPUT_WORKFLOW_GITHUB_TOKEN: 'token',
    });
    getWorkflowRunMock.mockResolvedValue({ data: {
      event: 'workflow_dispatch',
      path: '.github/workflows/recurring.yml@main',
      head_branch: 'main',
      head_repository: { id: 9 },
      repository: { id: 9 },
    } });
  });

  afterEach(() => {
    jest.resetAllMocks();
    jest.restoreAllMocks();
  });

  const artifact = (id: number, name: string, producer = { id: 12, head_branch: 'main', repository_id: 9, head_repository_id: 9 }) => ({
    id, name, workflow_run: producer, expired: false, created_at: '2026-01-01T00:00:00Z',
  });

  it('names the stream by display name and separates distinct workflow files and scopes', () => {
    const original = getWorkflowSessionScope();
    expect(original.name).toMatch(/^sudden-agent-workflow-Recurring workflow-review-[a-f0-9]{16}$/);
    process.env.INPUT_RESUME_SCOPE = 'validation';
    expect(getWorkflowSessionScope().name).not.toBe(original.name);
    delete process.env.INPUT_RESUME_SCOPE;
    process.env.GITHUB_WORKFLOW_REF = 'owner/repo/.github/workflows/different.yml@refs/heads/main';
    expect(getWorkflowSessionScope().name).not.toBe(original.name);
  });

  it('uses the highest artifact ID when creation times are tied', async () => {
    const scope = getWorkflowSessionScope();
    const artifacts = [artifact(20, scope.name), artifact(25, scope.name)];
    listArtifactsMock.mockResolvedValue({ data: { total_count: artifacts.length, artifacts } });

    await expect(downloadLatestArtifact('/session', scope)).resolves.toEqual(artifacts[1]);
    expect(downloadArtifactMock).toHaveBeenCalledWith(25, {
      path: '/session', findBy: { token: 'token', repositoryOwner: 'owner', repositoryName: 'repo', workflowRunId: 12 },
    });
  });

  it('skips an artifact whose workflow file differs from the current workflow', async () => {
    const scope = getWorkflowSessionScope();
    const artifacts = [artifact(20, scope.name), artifact(25, scope.name)];
    listArtifactsMock.mockResolvedValue({ data: { total_count: artifacts.length, artifacts } });
    getWorkflowRunMock.mockResolvedValueOnce({ data: {
      event: 'schedule', path: '.github/workflows/different.yml', head_branch: 'main',
      head_repository: { id: 9 }, repository: { id: 9 },
    } });

    await expect(downloadLatestArtifact('/session', scope)).resolves.toEqual(artifacts[0]);
  });

  it('rejects provenance from a fork or a different branch without downloading an artifact', async () => {
    const scope = getWorkflowSessionScope();
    const artifacts = [
      artifact(20, scope.name, { id: 12, head_branch: 'main', repository_id: 9, head_repository_id: 17 }),
      artifact(25, scope.name, { id: 13, head_branch: 'feature', repository_id: 9, head_repository_id: 9 }),
    ];
    listArtifactsMock.mockResolvedValue({ data: { total_count: artifacts.length, artifacts } });

    await expect(downloadLatestArtifact('/session', scope)).resolves.toBeNull();
    expect(getWorkflowRunMock).not.toHaveBeenCalled();
    expect(downloadArtifactMock).not.toHaveBeenCalled();
  });

  it('preserves the session artifact already uploaded by the same run', async () => {
    const scope = getWorkflowSessionScope();
    const artifacts = [artifact(20, scope.name, { id: 42, head_branch: 'main', repository_id: 9, head_repository_id: 9 })];
    listArtifactsMock.mockResolvedValue({ data: { total_count: artifacts.length, artifacts } });

    await expect(downloadLatestArtifact('/session', scope)).rejects.toThrow('Start a fresh workflow run');
    expect(downloadArtifactMock).not.toHaveBeenCalled();
  });
});
