# Transports

Reach a remote over HTTP, git://, ssh, a MessagePort, a WebSocket, libp2p or an httpeers mesh.

```typescript
import { Git } from "@statewalker/vcs-commands";
import { createDefaultTransports, createWebSocketConnector } from "@statewalker/vcs-transport";

const transports = createDefaultTransports();                 // http:// and https://
transports.register(createWebSocketConnector());              // ws:// and wss://

const git = Git.fromWorkingCopy(workingCopy, { transports });
await git.clone().setURI("wss://git.example.com/notes.git").call();
await git.push().setRemote("origin").call();                  // origin is wss://… now
```

That is the whole idea. A remote command (`clone`, `fetch`, `pull`, `push`, `ls-remote`) parses its
URL the way git does, asks the registry for the connector whose scheme matches, and runs git's
protocol over the session the connector returns. A connector returns one of two things:

- **a smart-HTTP endpoint** (`{ kind: "http", baseUrl, fetchImpl }`): requests to
  `<baseUrl>/info/refs` and `<baseUrl>/git-upload-pack`, sent through any `fetch` function;
- **a byte stream** (`{ kind: "native", duplex }`) carrying git's own native protocol, the one
  `git daemon` and `ssh` speak. The client writes git-daemon's request line first
  (`git-upload-pack /notes.git\0host=…\0`), so one server serves every repository its resolver
  finds.

Local paths and `file://` URLs never reach the registry: git's local transport serves them in
process, and a path naming a bundle file is read as a bundle remote. The connectors themselves
never open a socket or a process: `git://`, ssh and `ext::` get their byte streams from host
callbacks, which return a `Duplex` or a `MessagePort` (on Node, sockets come through
`@statewalker/vcs-utils-node/files`' `connectSocketPort`), so the same code runs in a browser, a
worker and on a server.

## Choosing a transport

| You have | Use | URL |
| --- | --- | --- |
| A git server (GitHub, Gitea, `git http-backend`, our `createFetchHandler`) | the built-in HTTP connector | `https://host/repo.git` |
| A TCP socket opener (Node, Deno, a WebSocket-to-TCP relay) | `createGitDaemonConnector` / `openSocket` | `git://host/repo.git` |
| A way to run `ssh` (Node `child_process`, a shell service) | `createSshConnector` / `exec` | `ssh://user@host/repo.git`, `host:repo.git` |
| A way to run a command (git's `ext::` remote helper) | `createExtConnector` / `extExec` | `ext::ssh -p 2222 %S example.com:repo.git` |
| A Worker, an iframe, another tab | `createMessagePortConnector`, `connectGitOverPortMux` | any scheme you register, e.g. `worker://local/repo.git` |
| A browser talking to your server without HTTP round trips | `createWebSocketConnector` | `wss://host/repo.git` |
| A libp2p node | `createLibp2pConnector` | `libp2p://<peer-id>/repo.git` |
| An httpeers mesh | `createHttpeersConnector` (`@statewalker/vcs-transport-httpeers`) | `httpeers://<peer-id>/repo.git`, `httpeers+git://<peer-id>/repo.git` |
| Any other byte stream (WebRTC, LiveKit, a custom tunnel) | `createDuplexConnector`, `createWebrunConnector` | any scheme you register |

Smart HTTP is stateless and goes through proxies, CDNs and CORS; it is the right choice when there
is an HTTP server. Every other transport keeps one stream open for the whole exchange, which is
cheaper on a peer-to-peer link and the only option where there is no HTTP at all.

## Registering connectors

```typescript
import { Git } from "@statewalker/vcs-commands";
import { createDefaultTransports } from "@statewalker/vcs-transport";
import { connectSocketPort } from "@statewalker/vcs-utils-node/files";

const transports = createDefaultTransports({
  fetchImpl: (request) => fetch(request),                    // the HTTP connector's fetch
  openSocket: (host, port) => connectSocketPort({ host, port }), // adds git:// (a MessagePort)
  exec: (target, command, env) => runSsh(target, command, env), // adds ssh
  extExec: ({ argv, env, cwd }) => runCommand(argv, env, cwd),  // adds ext::
});
transports.register(myConnector, { priority: 10 });          // asked before the defaults

// every remote command of this facade uses them
const git = Git.fromWorkingCopy(workingCopy, { transports });

// or one command at a time
await Git.fromWorkingCopy(workingCopy).fetch().setRemote(url).setTransports(transports).call();
```

`register` returns a function that unregisters the connector; `transports.clone()` copies a
registry to extend separately. Among connectors of equal priority, the one registered last wins,
so a registration overrides a default for the same scheme. git's own rules still apply on top:
`protocol.<scheme>.allow=never` refuses a scheme (`fatal: transport 'x' not allowed`), and
`protocol.version` reaches the connector (`request.protocolVersion`; a push always asks for v0).

A connector of your own is a name, its schemes and a `connect` function:

```typescript
transports.register({
  name: "worker",
  schemes: ["worker"],
  async connect(request) {
    // request.url (parsed as git parses it), request.service, request.protocolVersion
    return { kind: "native", duplex: await openStreamFor(request), handshake: "git-daemon" };
  },
});
```

## HTTP

```typescript
// client: built in
import { createDefaultTransports } from "@statewalker/vcs-transport";

const transports = createDefaultTransports({ headers: { "user-agent": "notes-app" } });
await git.clone().setURI("https://example.com/notes.git").setTransports(transports).call();
```

```typescript
// server: any Fetch-API host (Deno.serve, Bun.serve, a ServiceWorker, a Node adapter)
import { createFetchHandler } from "@statewalker/vcs-transport";

const handleGit = createFetchHandler({
  async resolveRepository(path) {
    return path === "/notes.git" ? { repository, refStore } : null;
  },
  receivePack: { hooks: { authorize: (commands, ctx) => isAllowedToPush(ctx) } },
});
Deno.serve(handleGit);
```

Credentials come from the command (`setCredentialsProvider`) or the connector's headers. The
handler speaks protocol v2 to clients that ask for it. It has no on/off switch for pushes: a
`resolveRepository` that returns `null`, or a `receivePack.hooks.authorize` that refuses, is how a
server says no.

### git's `http.*` configuration on the client

```ini
[http]
	extraHeader = X-Request-Source: notes-app
	followRedirects = initial
[http "https://git.example.com/"]
	userAgent = git/2.56.1
	maxRetries = 3
	retryAfter = 2
```

```typescript
await git
  .fetch()
  .setCredentialHelper({
    fill: ({ host, wwwAuthenticate }) => vault.lookup(host, wwwAuthenticate),
    approve: (credentials, { host }) => vault.save(host, credentials),
    reject: (_credentials, { host }) => vault.forget(host),
  })
  .setWarningCallback((line) => console.warn(line)) // "warning: rate limited, waiting 2 seconds before retry"
  .call();
```

Every remote command reads the repository's `http.*` keys for the remote's URL, with git's
URL matching (`http.<url>.<key>`: scheme, user, host with `*` components, port, path prefix;
the best match wins, `git config --get-urlmatch` gives the same answer), and hands them to the
smart-HTTP client as `HttpClientSettings`. The client then behaves as git's remote-curl:

- `http.extraHeader` lines go on every request, each value of every matching entry, an empty
  value clearing the list; a line overrides a header the client sets (`Authorization` from
  config wins over credentials, as curl lets a custom header win).
- `http.userAgent` (or `GIT_HTTP_USER_AGENT`) is the `User-Agent`; without it the host's
  `fetch` picks one (a browser keeps its own).
- `http.followRedirects` defaults to `initial`: the first request (`info/refs`) follows
  redirects and the later ones go to the base URL it ended at (git's "redirects re-root
  further requests"; a redirect that does not end in `/info/refs?service=...` is git's
  "unable to update url base from redirection"); `false` makes any redirect an error, `true`
  follows every one.
- A 401 asks the credential helper (`setCredentialHelper`) with the server's challenges, at
  most three times in all; credentials that worked are approved, refused ones rejected. The
  helper may answer `{ authtype, credential }` (`Bearer`, ...) as git 2.46's helpers do.
  `setCredentials` credentials go out from the first request on and never reach the helper.
  `http.emptyAuth=true` answers the first 401 with empty credentials before asking.
- A 429 on the first request is retried as git 2.52 does: `http.maxRetries` requests in all
  (git counts the first), waiting the response's `Retry-After` or `http.retryAfter`, failing at
  once past `http.maxRetryTime`; `GIT_HTTP_MAX_RETRIES`, `GIT_HTTP_RETRY_AFTER` and
  `GIT_HTTP_MAX_RETRY_TIME` override them. Under git 2.43 compatibility a 429 fails at once.

- Digest authentication is answered as curl answers it for git (MD5, SHA-256 and SHA-512-256,
  their `-sess` variants, `qop=auth`), preferred over Basic when the server offers both.
- `http.proactiveAuth` (git 2.46+) asks the credential helper before the first request.
- `http.postBuffer` decides which POSTs are held whole (and re-sent after a 401) and which are
  streamed once, after an empty probe request, as remote-curl's `post_rpc` does.
- With `GIT_SMART_HTTP=0`, or a server whose `info/refs` is a plain file, the client speaks the
  dumb protocol (walker.c): loose objects and packs fetched as files. Pushing to a dumb server
  (git's WebDAV `http-push`) is not supported.

What stays with the host's `fetch`: TLS (`http.sslVerify`, CA files, client certificates),
proxies (`http.proxy`, `HTTPS_PROXY`), cookies, HTTP versions, speed limits and the
Negotiate/NTLM schemes; none of those keys is read. In a browser a redirect that is not followed is
opaque: it fails as git's redirect error (reported as 302, the real status being hidden).

### Serving repositories on disk as `git http-backend` does

A server for repositories on disk usually wants what native git's `http-backend` gives: the
repository's own hooks, the settings of its config, and the services switched on and off by
`http.*`. `createServedFetchHandler` takes the same resolver as `serveGitConnection` (a path to a
`ServedRepository`), so one resolver serves git://, ssh and HTTP alike:

```typescript
import { createBasePathResolver, createServedFetchHandler } from "@statewalker/vcs-transport";
import { remoteHookSession, servedRepositoryOf } from "@statewalker/vcs-commands";

const handleGit = createServedFetchHandler({
  resolveRepository: createBasePathResolver({
    files,                 // the storage the repositories are in
    basePath: "/srv/git",  // http-backend's GIT_PROJECT_ROOT
    exportAll: true,       // GIT_HTTP_EXPORT_ALL (else git-daemon-export-ok is required)
    openRepository: async (gitDir) => {
      // the repository's config includes stay inside the storage (see "Security notes")
      const opened = await host.worktree.openRepository?.(`..${gitDir}`, {
        configIncludes: "files",
      });
      if (!opened) return undefined;
      const hooks = remoteHookSession(host, opened); // host: a WorkingCopy with a hook runner
      return servedRepositoryOf(opened, hooks ? { hooks } : {});
    },
  }),
  // http-backend's REMOTE_USER: who the web server authenticated
  remoteUser: (request) => userFromAuthorization(request.headers.authorization),
  // http-backend's REMOTE_ADDR, if the server knows the client's address
  remoteAddr: (request) => request.headers["x-forwarded-for"],
});
Deno.serve(handleGit);
```

The repository path handed to `resolveRepository` is decoded segment by segment, as a web server
decodes `PATH_INFO` for http-backend: `/my%20repo.git/info/refs` asks for `/my repo.git`. A
segment that encodes `/`, `\` or NUL, or does not decode, is a `404` that never reaches the
resolver, and the decoded path must still pass `isUnsafeServicePath`.

A push runs the repository's pre-receive, update, post-receive and post-update hooks (their
output relayed as `remote:` lines), push-to-checkout for `receive.denyCurrentBranch=updateInstead`,
and the reference-transaction hook through `ServedRepository.around`, which lasts until the push
has ended, not only until the response head is out. pre-receive gets `GIT_QUARANTINE_PATH`,
`GIT_OBJECT_DIRECTORY` and `GIT_ALTERNATE_OBJECT_DIRECTORIES` as git sets them, so a hook running
native git (`git cat-file -t $new`) reads the pushed objects before they are published. As in
tmp-objdir.c's `env_append`, the repository's objects are appended to the
`GIT_ALTERNATE_OBJECT_DIRECTORIES` the host sets (the host environment's
`alternateObjectDirectories`; `createNodeGitHostEnvironment` reads it from `env`), after a `:`
and C-quoted when the directory holds a `:` or starts with `"`.
Every hook of the push (reference-transaction and push-to-checkout included) inherits
`REMOTE_USER` and `REMOTE_ADDR` from `remoteUser` and `remoteAddr`, and, where the host sets no
committer, `GIT_COMMITTER_NAME=<user>` and `GIT_COMMITTER_EMAIL=<user>@http.<addr>`
(`anonymous`, `(none)` when unknown), as http-backend's `run_service` hands them to receive-pack.

Settings are layered as `serveGitService` layers them: git's defaults, the operator's `settings`,
what the repository's config sets (`receive.*`, `uploadpack.hideRefs`, `receive.hideRefs`,
`transfer.hideRefs`), then the resolver's `ServedRepository.settings`.

A resolver serving a working copy it holds itself, one without linked worktrees on disk
(`Git.init()` over a browser FilesApi, a window serving its repository to a peer), takes a push
of its checked-out branch through `settings.updateWorktree`, which receive-pack calls before
the ref moves (`ReceivePackConfig.updateWorktree`):

```typescript
import { pushToDeployWorkingCopy } from "@statewalker/vcs-commands";

const served: ServedRepository = {
  repository,
  refStore,
  settings: {
    bare: false,
    denyCurrentBranch: "updateInstead",
    // git's push_to_deploy: refused while the working tree has changes
    updateWorktree: (_ref, newOid) => pushToDeployWorkingCopy(workingCopy, newOid),
  },
};
```

`servedRepositoryOf` does this for a repository on disk (the push-to-checkout hook, else
`pushToDeploy` over its linked worktrees), so its resolvers need nothing more.

The services follow http-backend's rules, the repository's config over the handler's options,
with two differences that matter to a server of many tenants' repositories:

| Service | Default | Config | Option |
|---|---|---|---|
| upload-pack (fetch, clone) | served | `http.uploadpack` | `enableUploadPack` |
| receive-pack (push) | served only to a request with a `remoteUser` | `http.receivepack` | `enableReceivePack` |
| dumb protocol (`HEAD`, `info/refs`, `objects/...`) | served; `objects/...` refused while refs are hidden | `http.getanyfile` | `getAnyFile` |

- An option the operator sets to `false` is final: a repository's `http.receivepack=true` (or
  `http.uploadpack`, `http.getanyfile`) cannot turn back on what the operator turned off, where
  http-backend lets the repository's config decide. An option left unset (or `true`) is still
  overridden by the repository's config, as in git.
- The dumb protocol is answered only where upload-pack is served (`403` otherwise), where
  http-backend serves it whatever `http.uploadpack` says, and `info/refs` leaves out the refs
  upload-pack hides (`transfer.hideRefs`, `uploadpack.hideRefs`), where http-backend lists them
  all.

A POST to `git-upload-pack` or `git-receive-pack` whose `Content-Type` is not exactly
`application/x-git-<service>-request` is answered `415 Unsupported Media Type` with
http-backend's body, `Expected POST with Content-Type '<expected>', but received '<actual>'
instead.`, after the service check (a refused service is still a `403`).

A service that is not enabled, or an unknown one, is answered `403` with an empty body, as
http-backend answers it ("Service not enabled: 'receive-pack'" goes to `logger.info`, where
http-backend writes it to its stderr); a native client prints `The requested URL returned error:
403`. An unknown path or repository is a `404`, the wrong method a `405` with `Allow`.
`allowOverride: false` keeps the repositories' `http.*` from overriding the options. A
failure (a throwing `remoteUser`, `remoteAddr` or `around`, an `around` that returns without serving)
is a `500` with the fixed body `Internal server error`; the detail goes to `logger.error`.

#### The dumb protocol

With `http.getanyfile` on (the default, as in http-backend) a native client that speaks only
the dumb protocol (`GIT_SMART_HTTP=0`, or an old client) clones and fetches from the handler
as from http-backend:

```console
$ GIT_SMART_HTTP=0 git clone https://git.example.com/r.git
```

The handler answers http-backend's dumb routes with its content types and cache headers:

| Path | Content-Type | Caching |
|---|---|---|
| `HEAD`, `info/refs` | `text/plain` | `info/refs` no-cache; `HEAD` none, as http-backend |
| `objects/info/packs` | `text/plain; charset=utf-8` | no-cache |
| `objects/info/alternates`, `objects/info/http-alternates` | `text/plain` | no-cache |
| `objects/xx/<38 or 62 hex>` | `application/x-git-loose-object` | a year (`public, max-age=31536000`) |
| `objects/pack/pack-<hex>.pack` | `application/x-git-packed-objects` | a year |
| `objects/pack/pack-<hex>.idx` | `application/x-git-packed-objects-toc` | a year |

`HEAD` and `info/refs` come from the refs, as http-backend generates them, and so does
`objects/info/packs`: one `P pack-<hex>.pack` line per pack of the repository's own (not its
alternates'), the youngest first, then an empty line. `git update-server-info` is not needed,
and the files it writes are not read. The other files are read from the git directory
through `ServedRepository.files`, with `Content-Length` and `Last-Modified` as
`send_local_file` sends them; a missing one is a `404`. Paths outside http-backend's table
(upper-case hex, a short name) are a `404` before any lookup.

The files of a repository with `objects/info/alternates` are served as they are (a dumb client
then fetches from the alternate, given `http.followRedirects=true`). The repository's object
store reads its alternates as git does, so an annotated tag whose object only an alternate
holds is listed in `info/refs` with its peeled `^{}` line, as http-backend lists it.

`servedRepositoryOf` sets `files` for a repository opened from a FilesApi
(`OpenedRepository.files`, set by `Worktree.openRepository`), reading below its repository
directory (a linked worktree's common directory). A resolver of its own builds it with
`servedGitFilesOf(files, gitDir)`. A repository without `files`, one kept in a key-value, SQL or
in-memory store, has no loose objects or packs on disk to hand out: its dumb `HEAD` and
`info/refs` are still answered from its refs, and every `objects/...` path is a `404`, so a
dumb client cannot clone it (a smart client can).

Four differences from http-backend keep a server of many tenants' repositories safe:

- The object files fail closed under hidden refs. They hold everything, the objects only
  hidden refs reach included, so while any hidden-ref pattern applies to upload-pack (the
  operator's `settings.hideRefs` / `uploadPackHideRefs`, the repository's `transfer.hideRefs` /
  `uploadpack.hideRefs`, a resolver's `ServedRepository.settings`), every `objects/...` path
  is refused (`403`, as a disabled `getanyfile`) unless the operator passes `getAnyFile: true`.
  A repository's own `http.getanyfile=true` opts in only while its own config alone hides refs
  (and `allowOverride` is not false): where the operator's `settings` or the resolver's
  settings contribute hidden-ref patterns, a tenant's config cannot re-open the files that
  would hand out what the operator hid. `HEAD` and `info/refs` are still served: they leave
  the hidden refs out. With nothing hidden, http-backend's default stands and the files are
  served.

  ```ts
  // hidden refs, and the dumb protocol's files served anyway (their objects included)
  import { createServedFetchHandler } from "@statewalker/vcs-transport";

  createServedFetchHandler({ resolveRepository, settings: { hideRefs: ["refs/internal"] }, getAnyFile: true });
  ```

- Only the object directory is served: a file whose path, symbolic links followed where the
  FilesApi can read them, leaves `<git dir>/objects` (as resolved) is a `404`, so an
  `objects/info/alternates` linked to `../config` hands out nothing; http-backend opens
  whatever a link names. An absolute link (an `objects` directory linked to
  `/srv/shared/objects`) is followed only when the FilesApi tells where it is rooted on the
  host (`rootDirectory`, as the Node FilesApi does) and the target lies below that root;
  otherwise what it names is a `404`.
- A refusal or a missing file carries the no-cache headers once. http-backend sends them
  after the headers its route already set (a second copy, or beside a loose object's one-year
  caching).
- A `HEAD` request for a file is answered with its headers (`Content-Length` from its
  stats) and no body, without opening it; a `GET` opens the file at the first read of its
  body and closes it when the response is cancelled.

A server that relies on `uploadpack.allowAnySHA1InWant` staying off without hiding refs (an
unreachable object a client must not fetch by id) turns the dumb protocol off with
`getAnyFile: false`: its object files hand out every object the repository holds.

### Browsers and servers without CORS

```typescript
// on the server of the page's own origin: an edge Worker, Deno.serve, Bun.serve, a Node adapter
import { createGitHttpPassThrough } from "@statewalker/vcs-transport";

const handleGit = createGitHttpPassThrough({
  prefix: "/git/",
  upstreams: { github: "https://github.com/" },
});

export default {
  fetch(request: Request) {
    if (new URL(request.url).pathname.startsWith("/git/")) return handleGit(request);
    return serveSite(request); // the page itself
  },
};
```

```typescript
// the page clones through its own origin
await git.clone().setURI(`${location.origin}/git/github/owner/repo.git`).call();
// https://app.example.com/git/github/owner/repo.git/info/refs?service=git-upload-pack
//   → https://github.com/owner/repo.git/info/refs?service=git-upload-pack
```

A page can only read the answer of a cross-origin request when the server allows it (CORS), and
every smart-HTTP request needs a preflight first: `Git-Protocol` is not a CORS-safelisted header,
and neither are git's `Content-Type` values (`application/x-git-upload-pack-request`). GitHub,
GitLab, `git http-backend` behind a plain web server and many other git servers answer no
preflight, so the browser refuses every request to them before git's protocol starts. The page
can always reach its own origin, so the supported way is a **same-origin front** that forwards
git's requests: `createGitHttpPassThrough` is one, written with Web APIs only (`Request`,
`Response`, `fetch`), or a reverse proxy of your web server does the same job.

The front runs on a server, never in the browser: a Service Worker or a Web Worker of the page
is still the page's origin, and the browser applies CORS to its `fetch` as to the page's, so a
pass-through there fails exactly as the page does. Serve it from the page's own host (an edge
Worker in front of the site, a route of its Deno, Bun or Node server, or a `location` block of
its reverse proxy).

What a front must pass, and what `createGitHttpPassThrough` passes:

- the four smart-HTTP requests and nothing else: `GET <repo>/info/refs?service=git-upload-pack`
  or `?service=git-receive-pack`, `POST <repo>/git-upload-pack`, `POST <repo>/git-receive-pack`
  (the dumb protocol's file requests, LFS and anything else answer 404 or 403);
- the request headers `Git-Protocol` (protocol v2 is asked for there: drop it and the server
  falls back to v0), `Content-Type`, `Content-Encoding` (large upload-pack requests are gzipped),
  `Accept`, `Authorization` and `User-Agent`;
- the bodies unchanged, both ways: a front must not rewrite, re-encode or buffer-and-transform
  pkt-lines or packs. Request bodies are read whole before forwarding unless
  `streamRequestBodies: true` (not every host's `fetch` streams an upload);
- the answer's status, `Content-Type`, the caching headers, `WWW-Authenticate` (the client's
  credential prompt and Digest answers need the 401 challenge) and `Retry-After`; never
  `Set-Cookie`. `fetch` hands over the answer decoded, so `Content-Encoding` is not passed on.

It is **not an open proxy**: the only targets are the `upstreams` named at creation, and the
request names one by its key, never by a URL. Every segment of the repository path must be a
plain name once decoded (no `..`, no encoded `/` or `\`), so a base with a path
(`https://git.example.com/team/`) allows only the repositories below it. A redirect from an
upstream is followed only to an allowed upstream on the same host, rewritten to the front's
path; any other answers 502 (a redirect to another host, rewritten to the front's one origin,
would carry the client's `Authorization` along, which a client drops across hosts).

Credentials: the front sees every credential the page sends (`Authorization`), so it must run
where the page's users trust it, over HTTPS, without logging headers. It forwards no cookies:
the front's own session cookie never reaches an upstream, and an upstream cannot set one on the
front's origin. Every upstream of a front shares the front's origin, and git's credential
helpers key credentials by host (`credential.useHttpPath` is off by default), so a token
approved for one upstream is offered to the others. Keep one upstream host per front origin
(one host name per upstream, such as `github.git.example.com`), or give the client per-URL
credentials (git's helpers under `credential.useHttpPath=true`), so a user's token for one
server is never sent to another.

A front on another origin than the page (an edge Worker under its own host name) is itself a
cross-origin server: list the pages' origins in `allowOrigins` and it answers their preflights
and marks its answers (`Access-Control-Allow-Origin`, `WWW-Authenticate` and `Retry-After`
exposed); with no `allowOrigins` it adds no CORS header and serves same-origin pages only.
Hosting a public CORS proxy for every git server is out of scope: name the upstreams.

## git://

```typescript
// client (Node): each git:// session a socket's MessagePort (vcs-utils-node's adapter)
import { createDefaultTransports } from "@statewalker/vcs-transport";
import { connectSocketPort } from "@statewalker/vcs-utils-node/files";

const transports = createDefaultTransports({
  openSocket: (host, port) => connectSocketPort({ host, port }),
});
await git.clone().setURI("git://git.example.com/notes.git").setTransports(transports).call();
```

```typescript
// server: git-daemon's side on every connection
import { listenSocketPorts } from "@statewalker/vcs-utils-node/files";
import { createBasePathResolver, createGitDaemon } from "@statewalker/vcs-transport";
import { servedRepositoryOf } from "@statewalker/vcs-commands";

const resolveRepository = createBasePathResolver({
  files,                       // a FilesApi over the server's disk
  basePath: "/srv/git",        // git-daemon's --base-path
  openRepository: async (gitDir) => {
    const opened = await openRepository(gitDir);
    return opened && servedRepositoryOf(opened);
  },
});
const daemon = createGitDaemon({ resolveRepository, initTimeout: 10_000, timeout: 60_000 });
await listenSocketPorts({ host: "0.0.0.0", port: 9418 }, (port, peer) =>
  void daemon.serve(port, {
    ...(peer.remoteAddress !== undefined ? { remoteAddress: peer.remoteAddress } : {}),
    ...(peer.remotePort !== undefined ? { remotePort: String(peer.remotePort) } : {}),
  }),
);
```

Portable code never touches a socket: `openSocket` (and ssh's `exec`) may return a `Duplex`
or a `MessagePort` whose other end carries the stream, and `GitDaemon.serve` takes either.
On Node the socket adapter (`connectSocketPort`, `listenSocketPorts`, `socketMessagePort` in
`@statewalker/vcs-utils-node/files`) turns a TCP or Unix-domain socket into such a port; a
`MessageChannel` whose other end runs `serveGitOverPort`, a worker or a WebSocket bridge
serve the same way. The end of a client's request is the socket's FIN (the port's half-close),
the daemon's answer is flushed before the socket closes (`GitDaemon.serve` closes its port
with `messagePortDuplex`'s `drainTimeout`), and a reset or a closed port fails the other side.

The adapter opens every socket half-open (`allowHalfOpen: true`) and reads it only as fast as
the session pulls, so never wire a `net.Socket` to a duplex by hand: a socket without half-open
ends the server's answer at the client's half-close.

## ssh

The connector never runs a program: `exec` is the host's. A Node host might spawn the system
`ssh` client (a browser host would ask a shell service over a WebSocket instead):

```typescript
import { spawn } from "node:child_process";
import { createDefaultTransports, sshArgs } from "@statewalker/vcs-transport";

const transports = createDefaultTransports({
  // target: { host, port?, user? }; command: "git-upload-pack '/notes.git'"
  exec: async (target, command, env) => {
    const child = spawn("ssh", ["-o", "SendEnv=GIT_PROTOCOL", ...sshArgs(target), command], {
      env: { ...process.env, ...env },
    });
    return processDuplex(child); // stdout as the read side, stdin as the write side
  },
});
await git.fetch().setRemote("git@example.com:org/notes.git").setTransports(transports).call();
```

The connector builds the remote command as git does (`--upload-pack`, `remote.<name>.uploadpack`,
the path shell-quoted) and passes `GIT_PROTOCOL=version=2` in `env` when protocol v2 is asked for.
Always build the argument list with `sshArgs`: it puts `--` before the destination and refuses a
host or user that starts with `-`, so a URL cannot smuggle an ssh option in. On the server, an ssh
channel already names the service and the path; serve it with `serveGitService({ duplex, service,
path, gitProtocol, resolveRepository })` (`parseGitServiceCommand` reads the command an ssh server
was asked to run).

## ext::

```typescript
import { createDefaultTransports } from "@statewalker/vcs-transport";

const transports = createDefaultTransports({
  // argv as remote-ext expanded it (%S, %s, %G, %V), env with GIT_EXT_SERVICE
  extExec: async ({ argv, env, cwd }) => runWithoutShell(argv, { env, cwd }), // a Duplex or MessagePort
});
await git.fetch().setRemote("ext::ssh -p 2222 %S example.com:notes.git").setTransports(transports).call();
```

`createExtConnector` is git's `git-remote-ext`: it expands the command line as remote-ext does
(arguments end at an unescaped space, `%S`, `%s`, `% `, `%%`; `%G`/`%V` pass a git:// request's
repository and virtual host), and hands `{ argv, env, cwd }` to the host, which runs it without a
shell. The session is v0, and `--upload-pack`/`remote.<name>.uploadpack` are ignored with git's
warning. Without `extExec` an `ext::` URL is git's "unable to find remote helper for 'ext'", and
`protocol.ext.allow` (default `never` for git, as for us) must allow it first.

## MessagePort: same page and Worker

```typescript
// same page: one MessageChannel per session
import { createMessagePortConnector, serveGitOverPort } from "@statewalker/vcs-transport";

const serve = { resolveRepository, enableReceivePack: true };
transports.register(
  createMessagePortConnector({
    name: "local",
    schemes: ["local"],
    openPort: () => {
      const { port1, port2 } = new MessageChannel();
      serveGitOverPort(port2, serve);
      return port1;
    },
  }),
);
await git.clone().setURI("local://page/notes.git").setTransports(transports).call();
```

```typescript
// worker.ts: many sessions over the worker's own port
import { serveGitOverPortMux } from "@statewalker/vcs-transport";

await serveGitOverPortMux(self, { resolveRepository, enableReceivePack: true });
```

```typescript
// page.ts
import { connectGitOverPortMux, createWebrunConnector } from "@statewalker/vcs-transport";

const worker = new Worker(new URL("./worker.js", import.meta.url), { type: "module" });
const peer = await connectGitOverPortMux(worker);
transports.register(createWebrunConnector({ name: "worker", schemes: ["worker"], call: () => peer.call }));
await git.fetch().setRemote("worker://local/notes.git").setTransports(transports).call();
```

Both shapes run on webrun-rpc's stream tier: each direction moves one chunk at a time, so a large
pack never piles up in the port, and `Duplex.end` reaches the server as the end of its input. The
multiplexer serves at most 64 sessions at once (`maxPorts`). Code that runs one fixed service
without a registry (a `fetchOverDuplex` against a `serveOverDuplex`) pairs `messagePortDuplex` on
the client with `serveOverPort` on the server. `serveGitOverPort` and `serveOverPort` close their
port once the session is over (and with it the other end of a `MessageChannel`), so a session
nobody closes keeps neither a worker nor a Node process alive: right away when the client took the
whole answer, else `lingerTimeout` (1 s) after the server settled, for a client such as
`fetchOverDuplex`, which stops reading at the end of the protocol. `createMessagePortDuplex`, `messagePortFetch` and
`messagePortServe` are deprecated: they posted writes without backpressure.

## WebSocket

```typescript
// browser client
import { createWebSocketConnector } from "@statewalker/vcs-transport";

transports.register(createWebSocketConnector({ connectTimeout: 10_000 }));
await git.clone().setURI("wss://git.example.com/notes.git").setTransports(transports).call();
```

```typescript
// Node server with the `ws` package
import { WebSocketServer } from "ws";
import {
  DEFAULT_WEBSOCKET_MAX_FRAME_SIZE,
  serveGitOverWebSocket,
} from "@statewalker/vcs-transport";

new WebSocketServer({ port: 8080, maxPayload: DEFAULT_WEBSOCKET_MAX_FRAME_SIZE }).on(
  "connection",
  (socket) =>
    serveGitOverWebSocket(socket, {
      resolveRepository,
      initTimeout: 10_000,
      timeout: 60_000,
    }),
);
```

One session per socket, in binary frames. A WebSocket has no half-close, so an empty binary frame
ends its sender's direction. Writes leave in frames of at most 64 KiB; a received frame over 1 MiB
closes the socket with code 1009. Set the `ws` server's `maxPayload` to the same limit, so it never
buffers a larger frame before the adapter sees it. The browser's `WebSocket` cannot pause, so its
reader has to keep up; the `ws` socket pauses while its reader lags.

## libp2p

```typescript
import { createLibp2pConnector, GIT_LIBP2P_PROTOCOL, serveGitOverLibp2pStream } from "@statewalker/vcs-transport";
import { peerIdFromString } from "@libp2p/peer-id";

// server
await node.handle(GIT_LIBP2P_PROTOCOL, ({ stream }) =>
  serveGitOverLibp2pStream(stream, { resolveRepository, timeout: 60_000 }),
);

// client
transports.register(
  createLibp2pConnector({
    dial: (peer, protocol, { signal }) => node.dialProtocol(peerIdFromString(peer), protocol, { signal }),
    connectTimeout: 30_000,
  }),
);
await git.fetch().setRemote(`libp2p://${peerId}/notes.git`).setTransports(transports).call();
```

The adapter is duck-typed (no libp2p dependency): libp2p 3's message streams and libp2p 1/2's
`{ source, sink }` both fit. `Duplex.close` waits at most a second for what is written, then
aborts the stream, so a peer that stopped reading cannot hold a session open.

## HTTPeers

An httpeers mesh authorizes every caller with a membership token the hub minted, bound to the peer
the transport proved. `@statewalker/vcs-transport-httpeers` gives it two connectors.

```typescript
// smart HTTP over the mesh: httpeers://<peer>/<repo>
import { createHttpeersConnector } from "@statewalker/vcs-transport-httpeers";

transports.register(
  createHttpeersConnector({
    token: () => currentMembershipToken(),
    call: (peer) => connectionTo(peer).call,          // a webrun-streams caller to the peer
  }),
);
await git.clone().setURI(`httpeers://${peerId}/notes.git`).setTransports(transports).call();
```

```typescript
// the serving peer
import { gitRules, meshGitHandler, servePeerConnection } from "@statewalker/vcs-transport-httpeers";

const handler = meshGitHandler({
  resolveRepository,                                  // as createFetchHandler's
  access: { issuer: hubPeerId, rules: gitRules({ contributors: true }) },
});
// per incoming connection, once its transport proved the caller:
serve(params, servePeerConnection(handler, { remotePeer: provenPeerId }));
```

A member that already reaches peers through its own `fetch` (an httpeers member's edge) passes
`fetchImpl` and `` peerUrl: (peer) => `http://local/${edgeKey}/${peer}` `` instead of `call`; the
token is then optional, since the edge adds it. `peerUrl` is required there and carries the peer
in the path: peer ids are case-sensitive and a URL host is lower-cased. A token the connector
sends is pinned to the repository's URL under it (every peer behind an edge shares one origin), and
a redirect out of it is refused. The peer of an httpeers URL is letters, digits, `-` and `_`; a
`user@` or a `:port` is refused.

```typescript
// git's native protocol over httpeers-libp2p's duplex streams: httpeers+git://<peer>/<repo>
import { createDuplexMounts, openDuplex, serveDuplex } from "@statewalker/httpeers-libp2p";
import { HTTPEERS_GIT_DUPLEX_PATH, meshGitDuplexHandler } from "@statewalker/vcs-transport-httpeers";

// serving peer
const mounts = createDuplexMounts();
mounts.provide(
  HTTPEERS_GIT_DUPLEX_PATH,
  meshGitDuplexHandler({
    access: { issuer: hubPeerId, rules: gitRules({ contributors: true }) },
    resolveRepository: createBasePathResolver({ files, basePath: "/repos", exportAll: true, openRepository }),
    enableReceivePack: true,
    initTimeout: 10_000,
    timeout: 60_000,
  }),
);
await serveDuplex({ node, mounts });

// calling peer
transports.register(
  createHttpeersConnector({
    mode: "native",
    token,
    openStream: ({ peer, path, token }) => openDuplex({ node, peerId: peer, path, token }),
  }),
);
await git.fetch().setRemote(`httpeers+git://${peerId}/notes.git`).setTransports(transports).call();
```

Both serve the same rules. Every role with `git:read` may fetch; `git:write` (admins) may push to
any ref; with `gitRules({ contributors: true })` a member may push only into
`refs/peers/<its peer id>/*`, and a command outside it comes back as
`ng <ref> not allowed: this peer writes refs/peers/<id>/* only`. A token that is missing, expired,
forged or minted for another peer is refused: with 401 or 403 over HTTP, with git's
`ERR access denied: …` over the native stream; the stream's proven peer is the only identity
(an `access.provenPeer` is ignored). A native stream is authorized once, when it opens; to end the
stream of a member revoked while it runs, give the handler httpeers-access's `guardStream` as its
`guard`:

```typescript
import { createRevocations, guardStream } from "@statewalker/httpeers-access";

const revocations = createRevocations(); // kept in sync with the hub's
meshGitDuplexHandler({
  access,
  resolveRepository,
  guard: (serve, caller, context) =>
    guardStream(serve, {
      peerId: context.peerId,
      revocations,
      // the token's iat: a member re-admitted with a newer token gets through
      ...(caller.issuedAt !== undefined
        ? { claims: { sub: context.peerId, issuedAt: caller.issuedAt } }
        : {}),
    }),
});
```

Wrapping the handler from outside (`(input, ctx) => guardStream((i) => handler(i, ctx), { peerId:
ctx.peerId, revocations })(input)`) works too, but without the token's `issuedAt`: a peer revoked
once then stays refused, even with a token minted after.

## Any other stream

```typescript
import { createDuplexConnector, serveGitConnection } from "@statewalker/vcs-transport";

transports.register(
  createDuplexConnector({
    name: "tunnel",
    schemes: ["tunnel"],
    open: (request, { signal }) => openTunnel(request.url.host, { signal }), // a transport Duplex
    connectTimeout: 10_000,
  }),
);
// the other end:
await serveGitConnection({ duplex, resolveRepository });
```

`open`'s `signal` aborts when `connectTimeout` passes or when the command's own signal aborts
(`GitConnectRequest.signal`), whichever comes first; the session then fails, and a stream that
still opens is closed.

For a webrun-streams channel (WebRTC, LiveKit), register `serveGitOverWebrun(serve)` with the
channel's `serve` and reach it with `createWebrunConnector({ call: () => call })`.

## What every transport carries

The protocol on top is the same whatever carries it, so these work over HTTP, git://, ssh,
`ext::`, a port or a WebSocket alike, on the client and on our servers:

- **Protocol versions.** v0, v1 and v2 (`protocol.version`; a push is always v0, as git has no v2
  push). Servers answer what the client asks; `ext::` sessions are v0.
- **Shallow and partial clones.** `--depth`, `--shallow-since`, `--shallow-exclude`, `--unshallow`;
  `--filter` (servers offer it under `uploadpack.allowFilter` and `uploadpackfilter.*`), lazy
  fetches of promised objects, `--negotiate-only` and git's three negotiators.
- **Extensions of v2.** `object-info` (under `transfer.advertiseObjectInfo`), `bundle-uri`
  (`uploadpack.advertiseBundleURIs`), packfile URIs (`uploadpack.blobPackfileUri`, with
  `uploadpack.allowSidebandAll`), `ref-in-want` (`uploadpack.allowRefInWant`), `sideband-all`,
  `promisor-remote`, `session-id` (`transfer.advertiseSID`).
- **Pushes.** `report-status-v2`, atomic pushes, push options, `--force-with-lease` and
  `--force-if-includes`, signed pushes (`push --signed`, with `receive.certNonceSeed` on the
  receiving side), the proc-receive hook, and `receive.*` limits.
- **Namespaces.** A served repository's `settings.namespace` (git's `GIT_NAMESPACE`) shows a
  client only `refs/namespaces/<ns>/...`, stricter than git where a namespace's symbolic ref
  points out of it.
- **SHA-256.** Servers advertise `object-format=sha256`; clients read the server's format, and a
  fetch or push across formats is refused as git refuses it.

`git upload-archive` (`git archive --remote`) runs over git:// (with the daemon's
`enableUploadArchive` or `daemon.uploadarch`), ssh and local paths; smart HTTP has none, as in git.

## Security notes

- **Map paths with `createBasePathResolver`.** The path in a request line is client input. Every
  server checks it as git-daemon does (no `..`, `//`, NUL or backslash) before `resolveRepository`
  sees it; `createBasePathResolver` then maps it below a base directory the way git-daemon does
  (`--base-path`, `.git` suffixes, `~user` only with `userPath`, symbolic links followed and kept
  inside the base) and serves only repositories with a `git-daemon-export-ok` file unless
  `exportAll` is set. Never join the path to a directory yourself.
- **Pushes are off by default.** `serveGitConnection`, `serveGitService` and every adapter's
  server serve upload-pack only, until `enableReceivePack: true`. A repository's
  `daemon.receivepack` can turn it on for git:// (`allowOverride`, as git-daemon); the httpeers
  native handler never lets it. `createFetchHandler` decides per request (`resolveRepository`,
  `receivePack.hooks.authorize`); `createServedFetchHandler` serves receive-pack only to a
  request with a `remoteUser`, as http-backend does.
- **Bound the waiting.** Without limits a client may hold a server's session open forever: give
  `initTimeout` (git-daemon's `--init-timeout`, until the request line) and `timeout` (its
  `--timeout`, each wait for the client), and `connectTimeout` on the client's connectors.
- **Bound the frames.** The adapters never queue without limit: writes wait at the high water
  mark (1 MiB by default, `createByteQueue`). WebSocket frames over `maxFrameSize` (1 MiB) close
  the socket; set `ws`'s `maxPayload` to match. The port multiplexer serves at most `maxPorts`
  sessions at once.
- **Settings are layered.** What a served repository allows (`receive.denyDeletes`, hidden refs,
  `requestPolicy`, hooks) comes from, lowest first: git's defaults, the operator's `settings`, what
  the repository's config sets explicitly, then the resolver's `ServedRepository.settings`. A rule
  that must hold whatever a repository's config says goes in the last layer; hidden-ref lists are
  concatenated across the layers, so a repository cannot unhide what the resolver hides.
- **Confine config includes on a shared host.** `Worktree.openRepository(location, options)`
  reads the opened repository's config as git does by default (`configIncludes: true`): an
  `include.path` or `includeIf.*.path` with a `~/` path, an absolute path or one climbing above
  the storage (`../../etc/x`) is read from the host's filesystem through the worktree's
  environment. That is what a local fetch from `../other` expects, and git-daemon and
  http-backend do the same, so it stays the default. But on a server whose repositories are
  configured by people who must not read the server's files, an include would bring any file
  the server process can read into the repository's settings (and a device or a huge file
  into its memory).

  Open served repositories with `configIncludes: "files"`: only files inside
  the repository's own git directory are included (its common directory, and a linked
  worktree's git directory: not another tenant's `../other.git/config`), where their symbolic
  links lead, no `~/` path, an absolute path only inside the storage's `rootDirectory`, and none
  larger than 1 MiB (`MAX_CONFINED_INCLUDE_SIZE`, our hardening: git has no limit, and a pack file
  is no configuration); or `false` to follow none. A storage without `lstat`/`readlink` cannot
  tell links apart, so `"files"` follows no include there. The system and global config files
  are the operator's and keep git's rules either way. The same option reaches the settings the
  object and ref stores read (`createGitFilesBackend({ configIncludes })`).
- **Alternates borrow from other repositories.** A repository's `objects/info/alternates`
  names object directories its object store reads after its own (git's alternates, written by
  `git clone --shared`/`--reference`), and git always honours it: upload-pack sends what an
  alternate holds, receive-pack advertises the alternates' refs as `.have` lines.

  Ours reads
  alternates only through the storage's FilesApi (an absolute path only inside its
  `rootDirectory`, symbolic links followed only there), so no repository borrows from outside the
  storage. Inside it, a repository owner who can write `objects/info/alternates` can read any
  other repository's objects through upload-pack (as with git on a shared filesystem). Where the
  storage holds repositories of owners who must not read each other's objects, open them with
  `openRepository(location, { alternates: false })` (`createGitFilesBackend({ alternates: false
  })`): borrowed objects then read as missing. `$GIT_ALTERNATE_OBJECT_DIRECTORIES` is never
  applied to a repository `openRepository` opens (git clears it, `local_repo_env`, for the
  upload-pack or receive-pack of another repository); `configIncludes: "files"` does not touch
  alternates, which are no configuration.
- **Repositories other users own are refused.** `Worktree.openRepository` checks the opened
  repository's owner as git's `enter_repo` does for receive-pack, http-backend and git-daemon:
  its git directory (and the gitfile it was reached through) must belong to the server's user,
  or the protected configuration (system and global files, `git -c` through
  `$GIT_CONFIG_PARAMETERS` / `$GIT_CONFIG_COUNT`; never the repository's own config) must list
  it in `safe.directory` (`*`, a path, `<path>/*`); else it throws `DubiousOwnershipError`
  with git's "detected dubious ownership in repository at '<path>'" text, before the
  repository's config (and its includes) or alternates are read.

  A resolver that lets it
  through gets git's answers: `createServedFetchHandler` a 500 with no detail (http-backend's
  `die_webcgi`), `serveGitConnection` / `serveGitService` a dropped connection with no `ERR`
  line (git daemon's child dies); a resolver that answers `undefined` serves a "not a
  repository" refusal instead.

  Owners come from the storage's
  `lstat` (`LinkStats.uid`) and the user from `GitHostEnvironment.effectiveUid`
  (`createNodeGitHostEnvironment` takes `process.geteuid()`, `$SUDO_UID` for root): where
  either is missing (a browser, in-memory, KV/SQL or remote storage, Windows) the check passes,
  as git's does without file owners. A server whose storage belongs to one service user (the
  usual case) never notices; a server that serves other users' repositories on purpose lists
  them (`safe.directory=*`, or `/srv/git/*`) or opens them with `checkOwnership: false`. A
  local fetch, ls-remote and `clone --no-local` open their source whatever its owner (git
  2.48+'s upload-pack); a local push and a local clone's copy check it.

  `discoverRepository` (vcs-store-files) is git's setup discovery with both checks:
  dubious ownership, and `safe.bareRepository=explicit` refusing a bare repository found by
  walking up (not a `.git` directory or a linked worktree's or submodule's git directory
  inside one; never an explicit `gitDir`). These checks are opt-in for library callers: a
  `FileWorktree` or `createGitFilesBackend` constructed directly opens what it is given
  unchecked, so code that opens repositories from a user-supplied directory discovers them
  with `discoverRepository` first. The owner checks need a `GitHostEnvironment` with
  `effectiveUid`.
- **Hooks already run the owner's code.** With a hook runner installed, a served repository's
  `pre-receive`, `update` and `post-receive` scripts run on the server with its rights, so its
  owner can read whatever the server can, includes or not. Include confinement matters for
  serving without hooks (no `hookRunner`, or hooks for repositories whose owners are trusted
  only); confine the hooks themselves with the runner (a sandbox, a container) where owners
  are not trusted.
- **Identity is the transport's.** Over ssh and httpeers the transport proves who is calling;
  never take an identity from the payload. Over plain git:// and WebSocket there is none: put
  them behind something that authenticates, or serve read-only data.

See also: the [vcs-transport reference](../README.md), the
[vcs-transport-httpeers reference](../../vcs-transport-httpeers/README.md) and the
[vcs-commands reference](../../vcs-commands/README.md).
