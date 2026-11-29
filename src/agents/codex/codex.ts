import fs from 'fs';
import os from 'os';
import path from 'path';
import { downloadLatestArtifact, getWorkflowSessionScope, uploadArtifact, uploadWorkflowSession } from '../../github/artifacts';
import { isIssueOrPullRequest, isWorkflowSessionEvent } from '../../github/context';
import { runCommand } from '../../exec';
import type { ExecOptions } from '@actions/exec';
import { inputs } from '../../github/input';
import { isPermissionError } from '../../github/error';
import { info, setOutput, warning } from '@actions/core';
import { BootstrapOptions, BootstrapResult } from '../../agent';
import type { McpServerConfig } from '../../mcp';
import { CODEX_AUTH_SECRET_NAME, updateActionsSecret } from '../../github/secrets';

type AuthStrategy =
  | { kind: 'api_key'; apiKey: string }
  | { kind: 'auth_file'; authFile: string };

const CODEX_VERSION = '0.162.1';
const CODEX_DIR = path.join(os.homedir(), '.codex');
const CODEX_CONFIG_PATH = path.join(CODEX_DIR, 'config.toml');
const CODEX_AUTH_PATH = path.join(CODEX_DIR, 'auth.json');
const CODEX_SESSIONS_PATH = path.join(CODEX_DIR, 'sessions');
const SESSION_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

const ensureDir = (dir: string) => fs.mkdirSync(dir, { recursive: true });

const shouldResume = (): boolean => {
  if (!inputs.resume) return false;
  return isIssueOrPullRequest() || isWorkflowSessionEvent();
};

export const buildConfig = (mcpServers: McpServerConfig[]) => [
  'cli_auth_credentials_store = "file"',
  ...mcpServers.map(({ name, url }) => [
    `[mcp_servers.${name}]`,
    `url = "${url}"`,
    'default_tools_approval_mode = "approve"',
  ].join('\n')),
].join('\n\n');

const writeCodexConfig = (mcpServers: McpServerConfig[]) => {
  ensureDir(CODEX_DIR);
  fs.writeFileSync(CODEX_CONFIG_PATH, buildConfig(mcpServers));
};

const listRollouts = (root: string) => fs.readdirSync(root, { recursive: true, withFileTypes: true }).flatMap((file) => {
  if (!file.isFile() || !file.name.startsWith('rollout-') || !file.name.endsWith('.jsonl')) return [];

  const id = file.name.slice(-42, -6);
  if (!SESSION_ID.test(id)) return [];

  return [{ id: id.toLowerCase(), filePath: path.join(file.parentPath, file.name) }];
});

const restoreWorkflowSession = async (): Promise<BootstrapResult> => {
  const scope = getWorkflowSessionScope();
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sudden-agent-session-'));
  const expected = inputs.codexSessionId?.toLowerCase();

  try {
    const artifact = await downloadLatestArtifact(directory, scope);
    if (!artifact) {
      if (expected) throw new Error('No trusted artifact was found for the requested Codex session.');
      info('No previous session found');
      return { resumed: false };
    }

    const rollouts = listRollouts(directory);
    if (rollouts.length !== 1) throw new Error('The Codex session artifact must contain exactly one rollout.');
    const [rollout] = rollouts;
    if (expected && rollout.id !== expected) throw new Error('The Codex session artifact does not match the requested session.');

    const destination = path.join(CODEX_SESSIONS_PATH, path.relative(directory, rollout.filePath));
    ensureDir(path.dirname(destination));
    fs.copyFileSync(rollout.filePath, destination);
    info('Restored previous session');

    return { resumed: true, restoredSessionId: rollout.id };
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
};

const restoreSession = async (): Promise<BootstrapResult> => {
  if (!shouldResume()) return { resumed: false };
  ensureDir(CODEX_SESSIONS_PATH);

  try {
    if (isWorkflowSessionEvent()) return await restoreWorkflowSession();

    if (await downloadLatestArtifact(CODEX_SESSIONS_PATH)) {
      info('Restored previous session');
      return { resumed: true };
    } else {
      info('No previous session found');
      return { resumed: false };
    }
  } catch (error) {
    if (isPermissionError(error)) {
      throw new Error('Resume is enabled but the workflow lacks `actions: read` permission.');
    }
    throw error;
  }
};

const persistSession = async () => {
  if (!shouldResume()) return;
  if (isWorkflowSessionEvent()) return;
  await uploadArtifact(CODEX_SESSIONS_PATH);
};

const install = async () => {
  await runCommand('npm', ['install', '-g', `@openai/codex@${CODEX_VERSION}`]);
};

export const shouldPrepareLinuxSandbox = (): boolean => {
  if (inputs.sudo) return false;
  if (process.env.RUNNER_OS !== 'Linux') return false;
  if (process.env.RUNNER_ENVIRONMENT !== 'github-hosted') return false;

  return true;
};

const prepareLinuxSandbox = async () => {
  if (!shouldPrepareLinuxSandbox()) return;

  await runCommand('sudo', ['sysctl', '-w', 'kernel.unprivileged_userns_clone=1']);
  await runCommand('sudo', ['sysctl', '-w', 'kernel.apparmor_restrict_unprivileged_userns=0']);
};

export const resolveAuthStrategy = (): AuthStrategy => {
  const apiKey = inputs.agentApiKey?.trim() || undefined;
  const authFile = inputs.agentAuthFile?.trim() || undefined;

  if (apiKey && authFile) throw new Error('Set only one: `agent_api_key` or `agent_auth_file`.');
  if (authFile) return { kind: 'auth_file', authFile };
  if (apiKey) return { kind: 'api_key', apiKey };

  throw new Error('Missing auth: set `agent_api_key` or `agent_auth_file`.');
};

export const hasAuthFileChanged = (initialAuthFile: string, currentAuthFile: string): boolean => {
  return currentAuthFile.trim() !== initialAuthFile;
};

export const getAuthFileSecretUpdate = (
  initialAuthFile: string,
  currentAuthFile: string,
): { authFile: string; secretName: string } | undefined => {
  const trimmedAuthFile = currentAuthFile.trim();

  if (!hasAuthFileChanged(initialAuthFile, trimmedAuthFile)) return undefined;

  return {
    authFile: trimmedAuthFile,
    secretName: CODEX_AUTH_SECRET_NAME,
  };
};

const login = async () => {
  const auth = resolveAuthStrategy();

  if (auth.kind === 'auth_file') {
    ensureDir(CODEX_DIR);
    fs.writeFileSync(CODEX_AUTH_PATH, auth.authFile, { mode: 0o600 });
    return;
  }

  await runCommand('codex', ['login', '--with-api-key'], { input: Buffer.from(auth.apiKey, 'utf8') });
};

const persistAuthFileSecret = async () => {
  const auth = resolveAuthStrategy();

  if (auth.kind !== 'auth_file') return;
  if (!fs.existsSync(CODEX_AUTH_PATH)) {
    warning(`Cannot update ${CODEX_AUTH_SECRET_NAME} auth file secret: ${CODEX_AUTH_PATH} does not exist.`);
    return;
  }

  const update = getAuthFileSecretUpdate(
    auth.authFile,
    fs.readFileSync(CODEX_AUTH_PATH, 'utf8'),
  );

  if (!update) return;

  try {
    await updateActionsSecret(update.secretName, update.authFile);
    info(`Updated ${update.secretName} auth file secret`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    warning(`Failed to update ${update.secretName} auth file secret: ${message}`);
  }
};

export const parseModelInput = (value: string | undefined) => {
  if (!value) return {};
  const [model, reasoningEffort, serviceTier] = value.split('/').map((part) => part.trim());

  if (serviceTier && !reasoningEffort) {
    throw new Error('Invalid model input: service tier requires reasoning effort.');
  }

  return {
    model: model || undefined,
    reasoningEffort: reasoningEffort || undefined,
    serviceTier: serviceTier || undefined,
  };
};

const resolveOutputPath = (value: string): string => {
  const workspace = process.env.GITHUB_WORKSPACE ?? process.cwd();
  const outputPath = path.resolve(workspace, value);
  const roots = [workspace, process.env.RUNNER_TEMP];

  const allowed = roots.some((root) => {
    if (!root) return false;
    const relative = path.relative(root, outputPath);
    return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
  });

  if (!allowed) throw new Error('Codex structured output paths must be within the workspace or runner temp directory.');
  return outputPath;
};

const getRunInputs = () => {
  const { codexWorkspaceWrite, codexNetworkAccess, codexSessionId, codexOutputSchema, codexOutputFile, resume, resumeScope, sudo } = inputs;
  const persistWorkflowSession = resume && isWorkflowSessionEvent();

  if (codexWorkspaceWrite && sudo) throw new Error('Set only one: `codex_workspace_write` or `sudo`.');
  if (codexNetworkAccess && !codexWorkspaceWrite) throw new Error('`codex_network_access` requires `codex_workspace_write`.');
  if (resume && !persistWorkflowSession && (codexSessionId || codexWorkspaceWrite)) {
    throw new Error('`resume` with explicit Codex settings requires a scheduled or manually dispatched workflow.');
  }
  if (resumeScope && !persistWorkflowSession) throw new Error('`resume_scope` requires workflow session resume.');
  if (codexSessionId && !SESSION_ID.test(codexSessionId)) throw new Error('`codex_session_id` must be a UUID.');
  if (Boolean(codexOutputSchema) !== Boolean(codexOutputFile)) {
    throw new Error('Set both `codex_output_schema` and `codex_output_file` for structured Codex output.');
  }

  const outputSchema = codexOutputSchema ? resolveOutputPath(codexOutputSchema) : undefined;
  const outputFile = codexOutputFile ? resolveOutputPath(codexOutputFile) : undefined;
  if (outputSchema && outputSchema === outputFile) throw new Error('Codex schema and output paths must differ.');

  return { codexWorkspaceWrite, codexNetworkAccess, sessionId: codexSessionId?.toLowerCase(), outputSchema, outputFile, persistWorkflowSession };
};

const workspaceEnvironment = (networkAccess: boolean): NonNullable<ExecOptions['env']> => {
  const names = [
    'PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'SHELL', 'SYSTEMROOT', 'USERPROFILE', 'TMPDIR',
    ...(networkAccess ? ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'AWS_REGION', 'AWS_DEFAULT_REGION'] : []),
  ];

  return Object.fromEntries(names.flatMap((name) => {
    const value = process.env[name];
    return value === undefined ? [] : [[name, value]];
  }));
};

const readThreadId = (line: string): string | undefined => {
  try {
    const event: unknown = JSON.parse(line);
    if (!event || typeof event !== 'object') return;
    if (!('type' in event) || event.type !== 'thread.started') return;
    if (!('thread_id' in event) || typeof event.thread_id !== 'string') return;
    if (!SESSION_ID.test(event.thread_id)) return;

    return event.thread_id.toLowerCase();
  } catch {
    return;
  }
};

export const bootstrap = async ({ mcpServers }: BootstrapOptions): Promise<BootstrapResult> => {
  getRunInputs();

  const [restoration] = await Promise.all([
    restoreSession(),
    install(),
    prepareLinuxSandbox(),
  ]);
  writeCodexConfig(mcpServers);
  await login();

  return restoration;
};

export const teardown = async () => {
  await Promise.all([
    persistSession(),
    persistAuthFileSecret(),
  ]);
};

export const run = async (prompt: string, { resumed, restoredSessionId }: BootstrapResult = { resumed: false }) => {
  const { model, reasoningEffort, serviceTier } = parseModelInput(inputs.model);
  const { codexWorkspaceWrite, codexNetworkAccess, sessionId, outputSchema, outputFile, persistWorkflowSession } = getRunInputs();
  const resumeId = restoredSessionId ?? sessionId;
  const sandbox = codexWorkspaceWrite ? 'workspace-write' : inputs.sudo ? 'danger-full-access' : 'read-only';
  const execOptions: ExecOptions = { input: Buffer.from(prompt, 'utf8') };
  const args = [
    'exec',
    `--sandbox=${sandbox}`,
    ...(model ? [`--model=${model}`] : []),
    ...(reasoningEffort ? [`--config=model_reasoning_effort=${reasoningEffort}`] : []),
    ...(serviceTier ? [`--config=service_tier=${serviceTier}`] : []),
  ];

  if (inputs.sudo) {
    execOptions.env = { ...process.env, GITHUB_TOKEN: inputs.githubToken };
  }

  if (!codexWorkspaceWrite && !resumeId && !outputSchema && !persistWorkflowSession) {
    await runCommand('codex', [...args, '-', 'resume', '--last', '--skip-git-repo-check'], execOptions, 'stderr');
    return;
  }

  if (codexWorkspaceWrite) {
    execOptions.env = workspaceEnvironment(codexNetworkAccess);
    args.push(
      `--config=sandbox_workspace_write.network_access=${codexNetworkAccess}`,
      '--config=sandbox_workspace_write.exclude_tmpdir_env_var=true',
      '--config=sandbox_workspace_write.exclude_slash_tmp=true',
    );
  }

  if (outputSchema && outputFile) args.push('--output-schema', outputSchema, '--output-last-message', outputFile);
  args.push('--json', '--skip-git-repo-check');

  if (resumeId) args.push('resume', resumeId);
  else if (resumed) args.push('resume', '--last');
  args.push('-');

  const threadIds = new Set<string>();
  await runCommand('codex', args, {
    ...execOptions,
    listeners: {
      stdline: (line) => {
        const threadId = readThreadId(line);
        if (!threadId || threadIds.has(threadId)) return;
        threadIds.add(threadId);
        if (resumeId && resumeId !== threadId) return;
        if (threadIds.size === 1) setOutput('codex_session_id', threadId);
      },
    },
  }, 'none');

  if (threadIds.size !== 1 || (resumeId && !threadIds.has(resumeId))) {
    throw new Error('Codex did not report the expected session ID.');
  }

  if (persistWorkflowSession) {
    const rollouts = listRollouts(CODEX_SESSIONS_PATH).filter(({ id }) => threadIds.has(id));
    if (rollouts.length !== 1) throw new Error('Could not find the Codex session rollout to upload.');

    const artifact = await uploadWorkflowSession(CODEX_SESSIONS_PATH, rollouts[0].filePath);
    setOutput('codex_session_artifact_id', artifact.id);
    setOutput('codex_session_artifact_name', artifact.name);
  }
};
