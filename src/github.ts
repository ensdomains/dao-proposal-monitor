import { RequestError } from '@octokit/request-error';
import { Octokit } from '@octokit/rest';
import prettier from 'prettier';
import mdParser from 'prettier/plugins/markdown';

import { Env } from './worker';

type Proposal = {
  author: string;
  id: bigint | string;
  markdown: string;
  title: string | null;
  type: 'executable' | 'social';
};

type GitParams = {
  branch: string;
  ep: string;
};

type GitParamsWithProposal = GitParams & {
  proposal: Proposal;
};

export class GitHub {
  private octokit: Octokit;
  private owner: string;
  private repo: string;
  private upstreamOwner = 'ensdomains';
  private upstreamRepo = 'docs';

  constructor(env: Env) {
    if (!env.GITHUB_TOKEN || !env.GITHUB_REPO_OWNER || !env.GITHUB_REPO_NAME) {
      throw new Error('Missing GitHub config');
    }

    this.octokit = new Octokit({ auth: env.GITHUB_TOKEN });
    this.owner = env.GITHUB_REPO_OWNER;
    this.repo = env.GITHUB_REPO_NAME;

    if (env.IS_DEV) {
      // Open PRs against the user's own repo in dev mode
      this.upstreamOwner = env.GITHUB_REPO_OWNER;
      this.upstreamRepo = env.GITHUB_REPO_NAME;
    }
  }

  async addProposal(proposal: Proposal) {
    const branch = `prop/${proposal.id}`;
    const ep = await this.assignNumber();
    const createdBranch = await this.createBranch(branch);

    if (createdBranch) {
      await this.createFile({ branch, ep, proposal });
      const pr = await this.openPullRequest({ branch, ep });
      console.log(`Created PR ${pr.data.html_url}`);
    }
  }

  // Creates a new branch on the configured user's repo
  private async createBranch(branch: string) {
    const mainBranch = await this.octokit.rest.git.getRef({
      owner: this.owner,
      repo: this.repo,
      ref: 'heads/master',
    });

    try {
      return await this.octokit.rest.git.createRef({
        owner: this.owner,
        repo: this.repo,
        ref: `refs/heads/${branch}`,
        sha: mainBranch.data.object.sha,
      });
    } catch (error) {
      if (error instanceof RequestError) {
        console.error(error.message);
        return null;
      } else {
        throw error;
      }
    }
  }

  // Creates a new file in the configured user's repo
  private async createFile({ branch, ep, proposal }: GitParamsWithProposal) {
    const { author, id, markdown, title, type } = proposal;

    return this.octokit.rest.repos.createOrUpdateFileContents({
      owner: this.owner,
      repo: this.repo,
      path: `src/pages/dao/proposals/${ep}.mdx`,
      message: `Add EP ${ep}`,
      content: await this.formatFile({ author, ep, id, markdown, title, type }),
      branch,
    });
  }

  // Opens a pull request from the configured user's repo to the ENS docs repo
  private async openPullRequest({ branch, ep }: GitParams) {
    return this.octokit.rest.pulls.create({
      owner: this.upstreamOwner,
      repo: this.upstreamRepo,
      body: 'This is an automated pull request to add a new DAO proposal to the ENS docs.',
      title: `Add EP ${ep}`,
      head: `${this.owner}:${branch}`,
      base: 'master',
      maintainer_can_modify: true,
    });
  }

  // Assigns a number to the proposal
  private async assignNumber() {
    // Get the current term (each term is 1 year long, starting on July 1st)
    const [startingYear, startingTerm] = [2026, 7];
    const now = new Date();
    const termStartYear = now.getUTCMonth() < 6 ? now.getUTCFullYear() - 1 : now.getUTCFullYear();
    const currentTerm = termStartYear - startingYear + startingTerm;

    // Get the proposals that are already merged
    // filenames in the `src/pages/dao/proposals` directory are of the form `{ep}.mdx`
    const proposals = await this.octokit.rest.repos.getContent({
      owner: this.upstreamOwner,
      repo: this.upstreamRepo,
      path: 'src/pages/dao/proposals',
    });

    // Enforce that proposals.data is an array (which is always the case, since the path above is a directory)
    // This is just a formality to make TypeScript happy
    if (!Array.isArray(proposals.data)) {
      throw new Error('Proposals directory not found');
    }

    // Also get the proposals that are still in an open PR from this bot (branch `prop/{id}`, title `Add EP {ep}`)
    // Otherwise every proposal that comes in before the previous one is merged gets the same number
    const pullRequests = await this.octokit.paginate(this.octokit.rest.pulls.list, {
      owner: this.upstreamOwner,
      repo: this.upstreamRepo,
      state: 'open',
      per_page: 100,
    });

    const eps = [
      ...proposals.data.map((file) => file.name),
      ...pullRequests.filter((pr) => pr.head.ref.startsWith('prop/')).map((pr) => pr.title),
    ];

    // Take the highest number in the current term instead of counting, so sub-proposals (like 6.6.1) don't throw it off
    const currentTermNumbers = eps.flatMap((ep) => {
      const [, term, number] = ep.match(/(\d+)\.(\d+)/) ?? [];
      return Number(term) === currentTerm ? [Number(number)] : [];
    });
    const nextProposalNumber = Math.max(0, ...currentTermNumbers) + 1;

    return `${currentTerm}.${nextProposalNumber}`;
  }

  // Wraps the proposal's markdown in the ENS docs formatting, applies prettier, etc.
  private async formatFile({ author, ep, id, markdown, title, type }: Proposal & { ep: string }) {
    if (title) {
      // Under the first title, add authors and status info
      let metadataTable: string;

      if (type === 'executable') {
        metadataTable = `
| **Status**            | Active                                                                                                                        |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| **Discussion Thread** | [Forum](https://discuss.ens.domains/t/)                                                                                       |
| **Votes**             | [Snapshot](https://vote.ensdao.org/#/onchain/${id}), [Anticapture](https://app.anticapture.com/ens/governance/proposal/${id}) |`;
      } else {
        metadataTable = `
| **Status**            | Active                                               |
| --------------------- | ---------------------------------------------------- |
| **Discussion Thread** | [Forum](https://discuss.ens.domains/t/)              |
| **Votes**             | [Snapshot](https://vote.ensdao.org/#/offchain/${id}) |`;
      }

      markdown = markdown.replace(title, `[EP ${ep}] ${title}\n\n::authors\n\n${metadataTable}\n`);
    }

    // Add frontmatter
    markdown = `---
authors:
  - ${author}
proposal:
  type: '${type}'
---

${markdown}`;

    // Run prettier on the markdown, matching the ENS docs formatting
    const formatted = await prettier.format(markdown, {
      semi: false,
      tabWidth: 2,
      useTabs: false,
      singleQuote: true,
      trailingComma: 'es5',
      plugins: [mdParser],
      parser: 'mdx',
    });

    // Base64 encode the markdown (wrapping in `unescape` and `encodeURIComponent` to avoid issues with special characters like emojis)
    const content = btoa(unescape(encodeURIComponent(formatted)));
    return content;
  }
}
