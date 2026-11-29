import { DefaultArtifactClient } from '@actions/artifact';
import { create } from '@actions/glob';
import { context } from '@actions/github';
import { createHash } from 'node:crypto';
import path from 'path';
import { getIssueNumber, getSubjectType, isWorkflowSessionEvent } from './context';
import { inputs } from './input';
import { getOctokit } from './octokit';

type RepoArtifact = Awaited<
  ReturnType<ReturnType<typeof getOctokit>['rest']['actions']['listArtifactsForRepo']>
>['data']['artifacts'][number];

interface WorkflowSessionScope {
  name: string;
  workflowPath: string;
  ref: string;
  headRef: string;
}

export const normalizeName = (value: string) =>
  value.trim().replace(/["<>|:*?\r\n\\\/]+/g, '-');

const getArtifactName = () => {
  return `sudden-agent-${getSubjectType()}-${getIssueNumber()}-${normalizeName(context.workflow)}-${normalizeName(context.job)}`;
};

export const getWorkflowSessionScope = (): WorkflowSessionScope => {
  const { owner, repo } = context.repo;
  const { ref, job, workflow } = context;
  const workflowRef = process.env.GITHUB_WORKFLOW_REF ?? '';
  const prefix = `${owner}/${repo}/`;
  const suffix = `@${ref}`;

  if (!workflowRef.toLowerCase().startsWith(prefix.toLowerCase()) || !workflowRef.endsWith(suffix)) {
    throw new Error('Codex session resume requires the current GitHub workflow file and ref.');
  }
  const workflowPath = workflowRef.slice(prefix.length, -suffix.length);
  const headRef = ref.replace(/^refs\/(heads|tags)\//, '');
  if (!workflowPath.startsWith('.github/workflows/') || !headRef || headRef === ref || !job || !workflow) {
    throw new Error('Codex session resume requires a named GitHub workflow job on a branch or tag.');
  }

  const scope = inputs.resumeScope;
  if (scope && !/^[A-Za-z0-9_.-]{1,64}$/.test(scope)) throw new Error('Invalid `resume_scope`.');

  const key = createHash('sha256').update(JSON.stringify([workflowPath, ref, job, scope])).digest('hex').slice(0, 16);
  return {
    name: `sudden-agent-workflow-${normalizeName(workflow).slice(0, 80)}-${normalizeName(job).slice(0, 60)}-${key}`,
    workflowPath,
    ref,
    headRef,
  };
};

const listArtifactsByName = async (name: string): Promise<RepoArtifact[]> => {
  const { owner, repo } = context.repo;
  const perPage = 100;

  const fetchPage = async (page: number): Promise<RepoArtifact[]> => {
    const { data } = await getOctokit().rest.actions.listArtifactsForRepo({
      owner,
      repo,
      per_page: perPage,
      page,
      name,
    });

    if (page * perPage >= data.total_count) return data.artifacts;
    return data.artifacts.concat(await fetchPage(page + 1));
  };

  return fetchPage(1);
};

const artifactIsFromWorkflow = async (artifact: RepoArtifact, scope: WorkflowSessionScope): Promise<boolean> => {
  const producer = artifact.workflow_run;
  if (!producer?.id || producer.head_branch !== scope.headRef) return false;
  if (producer.head_repository_id !== producer.repository_id) return false;

  const { owner, repo } = context.repo;
  const { data: run } = await getOctokit().rest.actions.getWorkflowRun({ owner, repo, run_id: producer.id });
  if (!isWorkflowSessionEvent(run.event)) return false;
  if (run.head_branch !== scope.headRef || run.head_repository?.id !== producer.repository_id) return false;
  if (run.repository.id !== producer.repository_id) return false;

  return [scope.workflowPath, `${scope.workflowPath}@${scope.ref}`, `${scope.workflowPath}@${scope.headRef}`].includes(run.path);
};

const getLatestArtifact = async (scope?: WorkflowSessionScope): Promise<RepoArtifact | null> => {
  const name = scope?.name ?? getArtifactName();
  const artifacts = await listArtifactsByName(name);
  const time = (artifact: RepoArtifact) => artifact.created_at ? Date.parse(artifact.created_at) : 0;
  const candidates = artifacts.filter((artifact) => !artifact.expired).sort((a, b) =>
    time(b) - time(a) || (scope ? b.id - a.id : 0),
  );

  if (!scope) return candidates[0] ?? null;
  for (const artifact of candidates) {
    if (artifact.name !== name) continue;
    if (await artifactIsFromWorkflow(artifact, scope)) return artifact;
  }

  return null;
};

export const downloadLatestArtifact = async (
  downloadPath: string,
  scope?: WorkflowSessionScope,
): Promise<RepoArtifact | null> => {
  const { owner, repo } = context.repo;
  const latest = await getLatestArtifact(scope);
  const workflowRunId = latest?.workflow_run?.id;

  if (!latest) return null;
  if (!workflowRunId) throw new Error('Latest artifact missing workflow run id.');
  if (scope && workflowRunId === context.runId) {
    throw new Error('This run already saved a Codex session artifact. Start a fresh workflow run to resume it.');
  }

  await new DefaultArtifactClient().downloadArtifact(latest.id, {
    path: downloadPath,
    findBy: {
      token: inputs.githubToken,
      repositoryOwner: owner,
      repositoryName: repo,
      workflowRunId,
    },
  });

  return latest;
};

export const uploadArtifact = async (rootDirectory: string): Promise<void> => {
  const globber = await create(`${path.resolve(rootDirectory)}/**/*`, { matchDirectories: false });

  await new DefaultArtifactClient().uploadArtifact(getArtifactName(), await globber.glob(), rootDirectory);
};

export const uploadWorkflowSession = async (rootDirectory: string, rollout: string) => {
  const { name } = getWorkflowSessionScope();
  const { id } = await new DefaultArtifactClient().uploadArtifact(name, [rollout], rootDirectory);
  if (!id) throw new Error('GitHub did not confirm the Codex session artifact upload.');

  return { id, name };
};
