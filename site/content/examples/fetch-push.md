---
title: Clone, push, fetch
description: Two repositories in the tab, then the same over smart HTTP.
---

Git's transport between two repositories of this tab. First by local path, as
`git clone ../demo` does: the client and the server run git's upload-pack and receive-pack
protocols in process. Then over git's smart HTTP protocol, with a server that also runs in the
tab, so you can see the requests git makes.

A page cannot clone from GitHub or GitLab directly: they send no CORS headers, so the browser
refuses to read their answers. It reaches them through a [same-origin
front](/docs/packages/vcs-transport/transports/#browsers-and-servers-without-cors) that forwards
git's requests.

```js cell hidden
import { step } from "@site/lib/git-demo.ts";
import { serveOverHttp } from "@site/lib/http-remote.ts";
import { render, text } from "@site/lib/render.ts";
```

## The origin

```js cell echo run
const origin = await step(null, "the origin repository", async (repo) => {
  await repo.write("README.md", "# Shared project\n");
  await repo.commitAll("Add README.md");
  await repo.write("plan.md", "1. sync with git's own protocol\n");
  await repo.commitAll("Add plan.md");
});
display(render(origin));
```

## git clone

The clone has `origin/main` and `origin/HEAD`, as git sets them:

```js cell echo run
const cloned = await step(origin, "git clone /demo /clone", async (repo) => {
  const clone = await repo.workspace.repo("/clone");
  await clone.git.clone().setURI("/demo").call();
});
display(render(cloned, ["/clone", "/demo"]));
```

## Commit in the clone, git push

`/demo` has `main` checked out, and git refuses to update a checked-out branch
(`receive.denyCurrentBranch`), so the clone pushes to a new branch, `from-clone`.

```js cell echo run
const pushed = await step(cloned, "git push origin main:from-clone", async (repo) => {
  const clone = await repo.workspace.repo("/clone");
  await clone.write("plan.md", "1. sync with git's own protocol\n2. push back\n");
  await clone.commitAll("Extend the plan");
  return clone.git.push().setRemote("origin").add("main:refs/heads/from-clone").call();
});
display(render(pushed, ["/clone", "/demo"]));
```

## A commit on the origin, git fetch

`origin/main` moves in the clone; its own `main` stays where it was until it merges:

```js cell echo run
const fetched = await step(pushed, "git fetch origin", async (repo) => {
  await repo.write("README.md", "# Shared project\n\nNow with a plan.\n");
  await repo.commitAll("Describe the project");
  const clone = await repo.workspace.repo("/clone");
  await clone.git.fetch().setRemote("origin").call();
});
display(render(fetched, ["/clone", "/demo"]));
```

## The same over smart HTTP

`serveOverHttp(repo)` serves `/demo` at `https://git.example/demo/.git` with git's smart HTTP
protocol. Its handler takes the place of `fetch` for the client's transports, so nothing leaves
the tab and every request is recorded. The step returns the requests, in order: the clone's ref
advertisement and its two upload-pack rounds, then the push's advertisement and its pack.

```js cell echo run
const overHttp = await step(origin, "clone and push over HTTP", async (repo) => {
  const remote = serveOverHttp(repo);
  const clone = await repo.workspace.repo("/clone");
  const git = remote.client(clone);
  await git.clone().setURI(remote.url).call();
  await clone.write("NEW.md", "pushed over HTTP\n");
  await clone.commitAll("Push over HTTP");
  await git.push().setRemote("origin").add("main:refs/heads/over-http").call();
  return remote.requests;
});
display(text(overHttp.output.join("\n")));
display(render(overHttp, ["/clone", "/demo"]));
```

The transports are [packages/vcs-transport](../../../packages/vcs-transport); the same client
talks to any git HTTP server that allows the page's origin.
