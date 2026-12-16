// The stand-in's HTTP server (see stand-in.ts), in a process of its own: the tests call native
// git synchronously, which would block a server living in the test's own event loop.
// Usage: node stand-in-server.mjs <project root>; prints the port on its first line.
import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";

const root = process.argv[2];
const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };

const server = createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://stand-in");
  const key = /^\/(.+?)\.git\//.exec(url.pathname)?.[1];
  // created on first use, as Enroute's create_on_push
  if (key && !key.includes("..") && !existsSync(join(root, `${key}.git`)))
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", join(root, `${key}.git`)], {
      env: gitEnv,
    });
  const env = {
    ...gitEnv,
    GIT_PROJECT_ROOT: root,
    GIT_HTTP_EXPORT_ALL: "1",
    REQUEST_METHOD: req.method ?? "GET",
    PATH_INFO: decodeURIComponent(url.pathname),
    QUERY_STRING: url.search.slice(1),
    CONTENT_TYPE: req.headers["content-type"] ?? "",
    REMOTE_USER: "stand-in",
    REMOTE_ADDR: "127.0.0.1",
  };
  if (req.headers["content-encoding"]) env.HTTP_CONTENT_ENCODING = req.headers["content-encoding"];
  if (typeof req.headers["git-protocol"] === "string")
    env.GIT_PROTOCOL = req.headers["git-protocol"];
  const child = spawn(
    "git",
    [
      "-c",
      "http.receivepack=true",
      "-c",
      "receive.advertisePushOptions=true",
      "-c",
      "uploadpack.allowFilter=true",
      "-c",
      "uploadpack.allowAnySHA1InWant=true",
      "http-backend",
    ],
    { env },
  );
  req.pipe(child.stdin);
  let head = Buffer.alloc(0);
  let headDone = false;
  child.stdout.on("data", (chunk) => {
    if (headDone) return void res.write(chunk);
    head = Buffer.concat([head, chunk]);
    const end = head.indexOf("\r\n\r\n");
    if (end < 0) return;
    headDone = true;
    let status = 200;
    for (const line of head.subarray(0, end).toString().split("\r\n")) {
      const colon = line.indexOf(":");
      const name = line.slice(0, colon).trim();
      const value = line.slice(colon + 1).trim();
      if (name.toLowerCase() === "status") status = Number.parseInt(value, 10);
      else res.setHeader(name, value);
    }
    res.writeHead(status);
    res.write(head.subarray(end + 4));
  });
  child.stdout.on("end", () => res.end());
  child.on("error", () => res.destroy());
});
server.listen(0, "127.0.0.1", () => console.log(server.address().port));
