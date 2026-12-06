// A repository served over git's smart HTTP protocol inside the page: the served fetch handler
// stands in for `fetch`, so a clone or a push sends git's real requests (`info/refs`,
// `git-upload-pack`, `git-receive-pack`) and none leaves the tab. Real hosts (GitHub, GitLab)
// send no CORS headers, so a page cannot reach them (statewalker-root
// subjects/sites/research/vcs-in-page-git-examples.md, section 4).
import { Git, servedRepositoryOf } from "@statewalker/vcs-commands";
import {
  createBasePathResolver,
  createDefaultTransports,
  createServedFetchHandler,
} from "@statewalker/vcs-transport";
import type { Repo } from "./git-demo.js";

export interface HttpRemote {
  /** The repository's URL: `https://git.example<dir>/.git`. */
  url: string;
  /** Every request served, as `METHOD path?query`, in order. */
  requests: string[];
  /** `repo`'s Git facade, its remote commands sent to this server. */
  client(repo: Repo): Git;
}

/** Serves `origin` (fetch and push) at `https://git.example<origin.dir>/.git`. */
export function serveOverHttp(origin: Repo): HttpRemote {
  const requests: string[] = [];
  const worktree = origin.git.worktree;
  if (!worktree?.openRepository) throw new Error(`${origin.dir} has no worktree to serve from`);
  const handler = createServedFetchHandler({
    enableReceivePack: true,
    resolveRepository: createBasePathResolver({
      files: origin.workspace.files,
      basePath: "/",
      exportAll: true,
      openRepository: async (gitDir: string) => {
        const opened = await worktree.openRepository?.(gitDir);
        return opened && servedRepositoryOf(opened);
      },
    }),
  });
  const fetchImpl = async (request: Request) => {
    const url = new URL(request.url);
    requests.push(`${request.method} ${url.pathname}${url.search}`);
    return handler(request);
  };
  const transports = createDefaultTransports({ fetchImpl });
  return {
    url: `https://git.example${origin.dir}/.git`,
    requests,
    client: (repo) => Git.fromWorkingCopy(repo.git.workingCopy, { transports }),
  };
}
