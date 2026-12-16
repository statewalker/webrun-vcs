---
"@statewalker/vcs-transport": minor
---

**vcs-transport:** `createGitHttpPassThrough` is a same-origin front for git smart-HTTP servers that send no CORS headers (GitHub, GitLab, `git http-backend`): a `(request: Request) => Promise<Response>` for the page's own server (an edge Worker, Deno, Bun or a Node adapter; not a Service Worker, whose `fetch` is CORS-bound) that forwards only git's four smart-HTTP requests to an explicit list of upstreams, with `Git-Protocol`, `Content-Type`, `Content-Encoding` and `Authorization`, never cookies, and refuses every other target (no open proxy) and every redirect to another host. `allowOrigins` lets a front on another origin answer CORS preflights. The transports guide explains the recipe (statewalker/webrun-vcs#949).
