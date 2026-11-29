import { info, setFailed } from '@actions/core';
import { getAgent } from './agents';
import { postErrorComment } from './github/comment';
import { isIssueOrPullRequest } from './github/context';
import { githubMcpServer } from './github/mcp';
import { buildPrompt } from './prompt';
import { resolveTokenActor } from './github/identity';
import { fetchTrustedCollaborators, ensureWriteAccess, isTrustedCommentAuthor } from './github/security';
import { inputs } from './github/input';
import type { McpServerConfig } from './mcp';

const main = async () => {
  try {
    if (inputs.codexWorkspaceWrite) {
      const prompt = inputs.prompt;
      if (!prompt) throw new Error('Set `prompt` for Codex workspace-write runs.');

      const agent = await getAgent();
      try {
        const restoration = await agent.bootstrap({ mcpServers: [] });
        await agent.run(prompt, restoration);
      } finally {
        await Promise.allSettled([agent.teardown()]);
      }

      return;
    }

    const mcpServers: McpServerConfig[] = [];

    const [trustedCollaborators, tokenActor, agent] = await Promise.all([
      fetchTrustedCollaborators(),
      resolveTokenActor(),
      getAgent(),
      ensureWriteAccess(),
    ]);

    if (!isTrustedCommentAuthor(trustedCollaborators)) {
      return info('Skipping run: comment author is not trusted.');
    }

    try {
      if (!inputs.sudo) {
        mcpServers.push(await githubMcpServer.start());
      }

      const restoration = await agent.bootstrap({
        mcpServers,
      });

      await agent.run(buildPrompt({
        resumed: restoration.resumed && isIssueOrPullRequest(),
        trustedCollaborators,
        tokenActor,
      }), restoration);
    } finally {
      await Promise.allSettled([
        githubMcpServer.stop(),
        agent.teardown(),
      ]);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);

    setFailed(`sudden-agent failed: ${message}`);

    if (!inputs.codexWorkspaceWrite && isIssueOrPullRequest()) {
      await postErrorComment();
    }
  }
};

void main();
