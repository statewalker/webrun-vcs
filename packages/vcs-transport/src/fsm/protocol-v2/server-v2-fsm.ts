/**
 * Protocol V2 Server FSM.
 *
 * Handles the server side of Git protocol V2:
 * 1. Send capability advertisement
 * 2. Read and handle commands (ls-refs, fetch, object-info)
 * 3. Send appropriate responses
 */

import { isValidRefName } from "@statewalker/vcs-core";
import { encodeGitPath } from "@statewalker/vcs-utils/encoding";
import type { PktLineResult } from "../../api/transport-api.js";
import type { ProcessContext } from "../../context/process-context.js";
import { isRefHidden, visibleRefs } from "../../protocol/hidden-refs.js";
import { formatOf, isObjectIdOf } from "../../protocol/object-format.js";
import {
  parsePromisorRemoteInfo,
  parsePromisorRemoteNames,
} from "../../protocol/promisor-remote.js";
import {
  authorizeUpload,
  computeShallowUpdate,
  findUnreachableWant,
  INFINITE_DEPTH,
  includeTagCandidates,
  notifyUpload,
  notOurRef,
  okToGiveUp,
  packFromHook,
  packObjectsHookInput,
  peelFully,
  prepareServedShallow,
  resolveDeepenNot,
  ShallowSelectionError,
  type ShallowUpdate,
  sendPackStream,
  UploadPackRequestError,
  type UploadPackRequestParts,
} from "../fetch/index.js";
import { checkUploadPackFilter } from "../fetch/upload-pack-filter.js";
import type { FsmStateHandler, FsmTransition } from "../types.js";
import { type BlobPackfileUri, offloadedByUri, parseBlobPackfileUris } from "./packfile-uris.js";
import { strmapOrder } from "./strmap-order.js";
import {
  createEmptyFetchRequest,
  type FetchV2Request,
  objectInfoAttributes,
  serverV2Capabilities,
} from "./types.js";

/**
 * Server V2 FSM transitions.
 */
export const serverV2Transitions: FsmTransition[] = [
  // Entry: send capability advertisement
  ["", "START", "SEND_CAPABILITIES"],

  // Send capabilities
  ["SEND_CAPABILITIES", "CAPS_SENT", "READ_COMMAND"],
  ["SEND_CAPABILITIES", "ERROR", ""],

  // Read command from client
  ["READ_COMMAND", "LS_REFS", "HANDLE_LS_REFS"],
  ["READ_COMMAND", "FETCH", "HANDLE_FETCH"],
  ["READ_COMMAND", "OBJECT_INFO", "HANDLE_OBJECT_INFO"],
  ["READ_COMMAND", "BUNDLE_URI", "HANDLE_BUNDLE_URI"],
  ["READ_COMMAND", "FLUSH", ""], // Client done
  ["READ_COMMAND", "ERROR", ""],

  // Handle ls-refs command
  ["HANDLE_LS_REFS", "LS_REFS_DONE", "READ_COMMAND"],
  ["HANDLE_LS_REFS", "ERROR", ""],

  // Handle fetch command
  ["HANDLE_FETCH", "PARSE_FETCH_ARGS", "PARSE_FETCH"],

  // Parse fetch arguments
  ["PARSE_FETCH", "FETCH_PARSED", "VALIDATE_FETCH_WANTS"],
  ["PARSE_FETCH", "INVALID_REQUEST", "SEND_ERROR"],
  ["PARSE_FETCH", "ERROR", ""],

  // Validate fetch wants
  ["VALIDATE_FETCH_WANTS", "VALID", "PROCESS_HAVES"],
  ["VALIDATE_FETCH_WANTS", "NO_WANTS", "READ_COMMAND"],
  ["VALIDATE_FETCH_WANTS", "INVALID_WANT", "SEND_ERROR"],
  ["VALIDATE_FETCH_WANTS", "ERROR", ""],

  // Process haves and compute common base
  ["PROCESS_HAVES", "COMPUTED", "CHECK_READY_TO_SEND"],
  ["PROCESS_HAVES", "ERROR", ""],

  // Check if ready to send pack
  ["CHECK_READY_TO_SEND", "READY", "SEND_FETCH_RESPONSE"],
  ["CHECK_READY_TO_SEND", "NOT_READY", "SEND_ACKS_ONLY"],

  // Send acks-only response (need more haves)
  ["SEND_ACKS_ONLY", "ACKS_SENT", "READ_COMMAND"],
  ["SEND_ACKS_ONLY", "ERROR", ""],

  // Send full fetch response with packfile
  ["SEND_FETCH_RESPONSE", "SEND_ACKS", "SEND_ACKNOWLEDGMENTS"],

  // After "done", or without haves, the response has no acknowledgments section (git)
  ["SEND_FETCH_RESPONSE", "NO_ACKS", "SEND_SHALLOW_INFO"],

  // Send acknowledgments section
  ["SEND_ACKNOWLEDGMENTS", "ACKS_DONE", "SEND_SHALLOW_INFO"],
  ["SEND_ACKNOWLEDGMENTS", "ERROR", ""],

  // Send shallow-info section (if shallow requested), then wanted-refs: git master's order,
  // under every compatibility. Released upload-pack (2.43 to 2.56) writes wanted-refs first,
  // which released fetch-pack refuses (`expected 'packfile', received 'shallow-info'`): a
  // deliberate divergence (statewalker/webrun-vcs#571, tests/v2-section-order-native.test.ts)
  ["SEND_SHALLOW_INFO", "SHALLOW_DONE", "SEND_WANTED_REFS"],
  ["SEND_SHALLOW_INFO", "NO_SHALLOW", "SEND_WANTED_REFS"],
  ["SEND_SHALLOW_INFO", "INVALID_REQUEST", "SEND_ERROR"],
  ["SEND_SHALLOW_INFO", "ERROR", ""],

  // Send wanted-refs section (if want-ref used)
  ["SEND_WANTED_REFS", "REFS_DONE", "SEND_PACKFILE"],
  ["SEND_WANTED_REFS", "NO_WANTED_REFS", "SEND_PACKFILE"],
  ["SEND_WANTED_REFS", "ERROR", ""],

  // Send packfile
  ["SEND_PACKFILE", "PACKFILE_SENT", "READ_COMMAND"],
  ["SEND_PACKFILE", "ERROR", ""],

  // Handle object-info command
  ["HANDLE_OBJECT_INFO", "OBJECT_INFO_DONE", "READ_COMMAND"],
  ["HANDLE_OBJECT_INFO", "ERROR", ""],

  // Handle bundle-uri command
  ["HANDLE_BUNDLE_URI", "BUNDLE_URI_DONE", "READ_COMMAND"],
  ["HANDLE_BUNDLE_URI", "ERROR", ""],

  // Send error
  ["SEND_ERROR", "ERROR_SENT", ""],
];

/**
 * Server V2 FSM handlers.
 */
export const serverV2Handlers = new Map<string, FsmStateHandler<ProcessContext>>([
  // Initial handler
  ["", async () => "START"],

  // Send capability advertisement
  [
    "SEND_CAPABILITIES",
    async (ctx) => {
      // 2.5x's advertisement reads upload-pack's config and dies on a filter setting it
      // cannot read (2.43 advertised and died at the fetch command)
      if (ctx.config.uploadPackFilter?.configError !== undefined) {
        ctx.output.error = ctx.config.uploadPackFilter.configError;
        return "ERROR";
      }
      try {
        await ctx.transport.writeLine("version 2");

        for (const cap of advertisedCapabilities(ctx)) {
          await ctx.transport.writeLine(cap);
        }

        await ctx.transport.writeFlush();
        return "CAPS_SENT";
      } catch (e) {
        ctx.output.error = String(e);
        return "ERROR";
      }
    },
  ],

  // Read a command request: `command=<name>` and capability lines (in any order), up to the
  // delimiter that starts the arguments, or a flush (a command without arguments), as git's
  // serve.c process_request
  [
    "READ_COMMAND",
    async (ctx) => {
      try {
        const state = ctx.state as ServerV2State;
        // stateless-rpc (smart HTTP): one command per request, as git's serve loop
        if (ctx.config.statelessRpc && state.commandServed) return "FLUSH";

        let command: string | undefined;
        let seen = false;
        let clientFormat: string | undefined;
        while (true) {
          const pkt = await ctx.transport.readPktLine();
          if (pkt.type === "eof") {
            if (!seen) return "FLUSH";
            ctx.output.error = "the remote end hung up unexpectedly";
            return "ERROR";
          }
          if (pkt.type === "flush") {
            // nothing requested: the client ends the session
            if (!seen) return "FLUSH";
            // the command reads this flush as the end of its (empty) arguments
            state.argumentsEnded = true;
            break;
          }
          if (pkt.type === "delim") break;

          const line = pkt.text;
          if (line.startsWith("command=")) {
            const name = line.slice("command=".length);
            if (command !== undefined) {
              ctx.output.error = `command '${name}' requested after already requesting command '${command}'`;
              return "ERROR";
            }
            if (!V2_COMMANDS.has(name) || !advertisesCapability(ctx, name)) {
              ctx.output.error = `invalid command '${name}'`;
              return "ERROR";
            }
            command = name;
          } else if (line.startsWith("object-format=")) {
            clientFormat = line.slice("object-format=".length);
            if (!KNOWN_OBJECT_FORMATS.has(clientFormat)) {
              ctx.output.error = `unknown object format '${clientFormat}'`;
              return "ERROR";
            }
          } else if (
            (line === "session-id" || line.startsWith("session-id=")) &&
            advertisesCapability(ctx, "session-id")
          ) {
            // serve.c's session_id_receive (git's trace2 `client-sid`)
            ctx.output.clientSessionId = line.slice("session-id=".length);
          } else if (
            (line === "promisor-remote" || line.startsWith("promisor-remote=")) &&
            advertisesCapability(ctx, "promisor-remote")
          ) {
            // serve.c's promisor_remote_receive: the value is required
            if (!line.startsWith("promisor-remote=")) {
              ctx.output.error = "promisor-remote capability requires an argument";
              return "ERROR";
            }
            const accepted = parsePromisorRemoteNames(line.slice("promisor-remote=".length));
            const known = advertisedPromisorNames(ctx);
            ctx.output.acceptedPromisorRemotes = [
              ...new Set([
                ...(ctx.output.acceptedPromisorRemotes ?? []),
                ...accepted.filter((n) => known.includes(n)),
              ]),
            ];
          } else if (!isClientCapability(ctx, line)) {
            // serve.c's receive_client_capability: a key that is no capability, a command's
            // name, or a capability not advertised dies (no ERR packet)
            ctx.output.error = `unknown capability '${line}'`;
            return "ERROR";
          }
          seen = true;
        }

        if (command === undefined) {
          ctx.output.error = "no command requested";
          return "ERROR";
        }
        // a client that names no object format speaks sha1 (git)
        const serverFormat = serverObjectFormat(ctx);
        if ((clientFormat ?? "sha1") !== serverFormat) {
          ctx.output.error = `mismatched object format: server ${serverFormat}; client ${clientFormat ?? "sha1"}`;
          return "ERROR";
        }

        state.commandServed = true;
        ctx.state.currentCommand = command;
        // a fetch's sideband-all ends with it: the next command answers as it would alone
        state.fetchRequest = undefined;
        if (command === "ls-refs") return "LS_REFS";
        if (command === "fetch") return "FETCH";
        if (command === "bundle-uri") return "BUNDLE_URI";
        return "OBJECT_INFO";
      } catch (e) {
        ctx.output.error = String(e);
        return "ERROR";
      }
    },
  ],

  // Handle ls-refs command
  [
    "HANDLE_LS_REFS",
    async (ctx) => {
      try {
        let symrefs = false;
        let peel = false;
        let unborn = false;
        const refPrefixes: string[] = [];

        // Read arguments until flush
        while (true) {
          const pkt = await readArgument(ctx);
          if (pkt.type === "flush") break;
          if (pkt.type === "delim") continue;
          if (pkt.type === "eof") {
            ctx.output.error = "Unexpected end of stream in ls-refs args";
            return "ERROR";
          }

          const line = pkt.text;
          if (line === "symrefs") symrefs = true;
          else if (line === "peel") peel = true;
          else if (line === "unborn") unborn = true;
          else if (line.startsWith("ref-prefix ")) {
            refPrefixes.push(line.slice(11));
          } else {
            // ls_refs dies on any other argument, with no ERR packet
            ctx.output.error = `unexpected line: '${line}'`;
            return "ERROR";
          }
        }

        // Get refs: hidden ones are not listed (git's ls-refs with hideRefs)
        const allRefs = visibleRefs(
          await ctx.refStore.listAll(),
          ctx.config.hiddenRefs,
          ctx.config.namespace,
        );
        const matches = (name: string) =>
          refPrefixes.length === 0 || refPrefixes.some((p) => name.startsWith(p));

        // An unborn HEAD (a symref to a branch with no commit yet) comes first, as git's
        // send_possibly_unborn_head: only with both `unborn` (and advertised) and `symrefs`
        if (
          unborn &&
          symrefs &&
          advertisesFeature(ctx, "ls-refs", "unborn") &&
          matches("HEAD") &&
          !allRefs.some(([name]) => name === "HEAD") &&
          ctx.refStore.getSymrefTarget
        ) {
          const headTarget = await ctx.refStore.getSymrefTarget("HEAD");
          if (headTarget) {
            await ctx.transport.writeLine(`unborn HEAD symref-target:${headTarget}`);
          }
        }

        // Send refs
        for (const [name, oid] of allRefs) {
          if (!matches(name)) continue;
          let line = `${oid} ${name}`;

          if (symrefs && ctx.refStore.getSymrefTarget) {
            const target = await ctx.refStore.getSymrefTarget(name);
            if (target) {
              line += ` symref-target:${target}`;
            }
          }
          if (peel) {
            // fully peeled, through a chain of tags (git's peel_iterated_oid)
            const peeled = await peelFully(ctx.repository, oid);
            if (peeled) line += ` peeled:${peeled}`;
          }

          await ctx.transport.writeLine(line);
        }

        await ctx.transport.writeFlush();
        return "LS_REFS_DONE";
      } catch (e) {
        ctx.output.error = String(e);
        return "ERROR";
      }
    },
  ],

  // Handle fetch command - initialize request
  [
    "HANDLE_FETCH",
    async (ctx) => {
      try {
        const state = ctx.state as ServerV2State;
        await prepareServedShallow(ctx);
        state.fetchRequest = createEmptyFetchRequest();
        state.sendAcks = undefined;
        state.shallowUpdate = undefined;
        ctx.state.serverShallow = undefined;
        ctx.state.serverUnshallow = undefined;
        return "PARSE_FETCH_ARGS";
      } catch (e) {
        ctx.output.error = String(e);
        return "ERROR";
      }
    },
  ],

  // Parse fetch arguments
  [
    "PARSE_FETCH",
    async (ctx) => {
      try {
        const state = ctx.state as ServerV2State;
        const req = state.fetchRequest;
        if (!req) {
          ctx.output.error = "Internal error: fetchRequest not initialized";
          return "ERROR";
        }

        while (true) {
          const pkt = await readArgument(ctx);
          if (pkt.type === "flush") break;
          if (pkt.type === "delim") continue;
          if (pkt.type === "eof") {
            ctx.output.error = "Unexpected end of stream in fetch args";
            return "ERROR";
          }

          const line = pkt.text;

          if (line.startsWith("want ")) {
            req.wants.push(line.slice(5));
            req.wantOrder ??= [];
            req.wantOrder.push({ want: line.slice(5) });
          } else if (line.startsWith("want-ref ")) {
            // only with uploadpack.allowRefInWant (process_args): else git dies on an
            // unexpected line, with no ERR packet
            if (!ctx.config.allowRefInWant) {
              ctx.output.error = `unexpected line: '${line}'`;
              return "ERROR";
            }
            req.wantRefs.push(line.slice(9));
            req.wantOrder ??= [];
            req.wantOrder.push({ wantRef: line.slice(9) });
          } else if (line.startsWith("have ")) {
            req.haves.push(line.slice(5));
          } else if (line === "done") {
            req.done = true;
          } else if (line === "wait-for-done") {
            req.waitForDone = true;
          } else if (line.startsWith("shallow ")) {
            req.shallow.push(line.slice(8));
          } else if (line.startsWith("deepen ")) {
            const depth = Number(line.slice(7));
            if (!Number.isInteger(depth) || depth <= 0) {
              ctx.output.error = `Invalid deepen: ${line}`;
              return "INVALID_REQUEST";
            }
            req.deepen = depth;
          } else if (line.startsWith("deepen-since ")) {
            // git refuses 0 (and its -1): no positive time is no cutoff
            const since = Number(line.slice(13));
            if (!Number.isInteger(since) || since <= 0) {
              ctx.output.error = `Invalid deepen-since: ${line}`;
              return "INVALID_REQUEST";
            }
            req.deepenSince = since;
          } else if (line.startsWith("deepen-not ")) {
            req.deepenNot = req.deepenNot ?? [];
            req.deepenNot.push(line.slice(11));
          } else if (line === "deepen-relative") {
            req.deepenRelative = true;
          } else if (line.startsWith("filter ")) {
            // only with uploadpack.allowFilter (process_args): else git dies on an unexpected
            // line, with no ERR packet
            if (!advertisesFetchFeature(ctx, "filter")) {
              ctx.output.error = `unexpected line: '${line}'`;
              return "ERROR";
            }
            // git dies at a second one (list_objects_filter_die_if_populated)
            if (req.filter !== null) req.filterRepeated = true;
            else req.filter = line.slice(7);
          } else if (line === "thin-pack") {
            req.thinPack = true;
          } else if (line === "no-progress") {
            req.noProgress = true;
          } else if (line === "include-tag") {
            req.includeTags = true;
          } else if (line === "ofs-delta") {
            req.ofsDeltas = true;
          } else if (line === "sideband-all") {
            // only with uploadpack.allowSidebandAll (process_args): else git dies on an
            // unexpected line, with no ERR packet
            if (!ctx.config.allowSidebandAll) {
              ctx.output.error = `unexpected line: '${line}'`;
              return "ERROR";
            }
            req.sidebandAll = true;
          } else if (line.startsWith("packfile-uris ")) {
            // only with an uploadpack.blobPackfileUri value (process_args): else an unexpected
            // line; a second one is an ERR. git before 2.45 takes any, a second one adding to
            // the first (uploadPackBefore245)
            const legacy = ctx.config.uploadPackBefore245 === true;
            if (!legacy && !ctx.config.blobPackfileUris?.length) {
              ctx.output.error = `unexpected line: '${line}'`;
              return "ERROR";
            }
            if (legacy) {
              req.packfileUriProtocols = [
                ...(req.packfileUriProtocols ?? []),
                ...line.slice("packfile-uris ".length).split(","),
              ];
              continue;
            }
            if (req.packfileUriProtocols?.length) {
              ctx.output.error = "multiple packfile-uris lines forbidden";
              return "INVALID_REQUEST";
            }
            req.packfileUriProtocols = line.slice("packfile-uris ".length).split(",");
          }
        }
        // packfile URIs need sideband-all: without it the protocols are forgotten
        if (!req.sidebandAll) req.packfileUriProtocols = undefined;

        return "FETCH_PARSED";
      } catch (e) {
        ctx.output.error = String(e);
        return "ERROR";
      }
    },
  ],

  // Validate fetch wants
  [
    "VALIDATE_FETCH_WANTS",
    async (ctx) => {
      try {
        const state = ctx.state as ServerV2State;
        const req = state.fetchRequest;
        if (!req) {
          ctx.output.error = "Internal error: fetchRequest not initialized";
          return "ERROR";
        }

        ctx.state.wants = new Set();
        ctx.state.wantedRefs = new Map();

        // process_args refuses wants and want-refs line by line (parse_want: a missing
        // object; parse_want_ref: an unknown ref), so the first refusal in request order
        // is the one git reports
        const policyFirst = ctx.config.requestPolicy ?? "ANY";
        for (const item of req.wantOrder ?? []) {
          if ("want" in item) {
            if (policyFirst === "ANY" && !(await ctx.repository.has(item.want))) {
              ctx.output.error = notOurRef(item.want);
              ctx.output.invalidWant = item.want;
              return "INVALID_WANT";
            }
          } else if (!(await wantRefTarget(ctx, item.wantRef))) break;
        }

        // Resolve want-refs to OIDs; a hidden ref is unknown (git's parse_want_ref)
        for (const refName of req.wantRefs) {
          // refs_read_ref reads only well-formed names: another spelling of a hidden ref
          // (`refs//hidden/x`, `refs/./hidden/x`) is an unknown ref, never read
          const oid = await wantRefTarget(ctx, refName);
          if (!oid) {
            ctx.output.error = `unknown ref ${refName}`;
            ctx.output.invalidWant = refName;
            return "INVALID_WANT";
          }
          if (ctx.state.wantedRefs.has(refName) && !ctx.config.uploadPackBefore245) {
            ctx.output.error = `duplicate want-ref ${refName}`;
            return "INVALID_WANT";
          }
          ctx.state.wants.add(oid);
          ctx.state.wantedRefs.set(refName, oid);
        }

        // An advertised filter (an unadvertised one died while parsing) must parse and pass
        // the allow-list (process_args: git dies, an allow-list refusal sent as ERR first),
        // then goes to exportPack as `filterSpec`
        if (req.filter !== null) {
          const refused = req.filterRepeated
            ? { message: "multiple filter-specs cannot be combined", reported: false }
            : checkUploadPackFilter(req.filter, ctx.config.uploadPackFilter);
          if (refused) {
            ctx.output.error = refused.message;
            return refused.reported ? "INVALID_WANT" : "ERROR";
          }
        }

        // Direct wants: by default any object the repository has, as git's v2 upload-pack
        // (its parse_want refuses only a missing object, whatever uploadpack.allow* say); a
        // stricter policy is ours. "not our ref" for anything refused
        const policy = ctx.config.requestPolicy ?? "ANY";
        const allRefs = [...(await ctx.refStore.listAll())];
        // every tip, hidden ones too (git's allowTipSHA1InWant / allowReachableSHA1InWant)
        const tips = allRefs.map(([, oid]) => oid);
        let refused: string | undefined;
        if (policy === "ANY") {
          for (const oid of req.wants) {
            if (!(await ctx.repository.has(oid))) {
              refused = oid;
              break;
            }
          }
        } else if (policy === "ADVERTISED" || policy === "TIP") {
          const tipSet = new Set(
            policy === "TIP"
              ? tips
              : visibleRefs(allRefs, ctx.config.hiddenRefs, ctx.config.namespace).map(
                  ([, oid]) => oid,
                ),
          );
          refused = req.wants.find((oid) => !tipSet.has(oid));
        } else {
          refused = await findUnreachableWant(ctx.repository, req.wants, tips);
        }
        if (refused !== undefined) {
          ctx.output.error = notOurRef(refused);
          ctx.output.invalidWant = refused;
          return "INVALID_WANT";
        }
        for (const oid of req.wants) ctx.state.wants.add(oid);

        // the authorize hook decides before the response
        const denied = await authorizeUpload(
          ctx.config,
          ctx.refStore,
          ctx.repository,
          uploadRequest(ctx),
        );
        if (denied !== undefined) {
          ctx.output.error = denied;
          return "INVALID_WANT";
        }

        // upload_pack_v2: a request without wants (and without wait-for-done) wants nothing:
        // no answer at all
        if (ctx.state.wants.size === 0 && !req.waitForDone) return "NO_WANTS";

        return "VALID";
      } catch (e) {
        ctx.output.error = String(e);
        return "ERROR";
      }
    },
  ],

  // Process haves
  [
    "PROCESS_HAVES",
    async (ctx) => {
      try {
        const state = ctx.state as ServerV2State;
        const req = state.fetchRequest;
        if (!req) {
          ctx.output.error = "Internal error: fetchRequest not initialized";
          return "ERROR";
        }

        ctx.state.commonBase = new Set();
        const acks: string[] = [];
        ctx.state.acks = acks;

        // upload-pack.c's process_haves over do_got_oid: a held commit marks its parents
        // THEY_HAVE before its own flag is looked at, and since git 2.45 only an object not
        // yet marked is acknowledged (`have_obj`), so a have whose child came first in the
        // request, or a repeated one, gets no ACK. git before 2.45 acknowledged every have
        // it held (`common`), repeats included. The pack and `ok_to_give_up` see every held
        // have either way (a skipped one is reachable from one kept).
        const everyHave = ctx.config.acknowledgeEveryHave === true;
        const theyHave = new Set<string>();
        for (const oid of req.haves) {
          if (!(await ctx.repository.has(oid))) continue;
          ctx.state.commonBase.add(oid);
          if (everyHave) {
            acks.push(oid);
            continue;
          }
          const commit = await ctx.repository.getCommitInfo?.(oid);
          for (const parent of commit?.parents ?? []) theyHave.add(parent);
          if (theyHave.has(oid)) continue;
          theyHave.add(oid);
          acks.push(oid);
        }

        return "COMPUTED";
      } catch (e) {
        ctx.output.error = String(e);
        return "ERROR";
      }
    },
  ],

  // Check if ready to send pack
  [
    "CHECK_READY_TO_SEND",
    async (ctx) => {
      try {
        const state = ctx.state as ServerV2State;
        const req = state.fetchRequest;
        if (!req) {
          ctx.output.error = "Internal error: fetchRequest not initialized";
          return "ERROR";
        }

        // git's FETCH_SEND_ACKS: after "done", or without haves, the pack follows at once
        // (and no acknowledgments section); otherwise "ready" only once every want reaches a
        // common commit (ok_to_give_up), and never with "wait-for-done"
        state.sendAcks = false;
        if (req.done || req.haves.length === 0) return "READY";
        if (req.waitForDone) return "NOT_READY";
        const ready = await okToGiveUp(ctx.repository, ctx.state.wants, ctx.state.commonBase);
        if (!ready) return "NOT_READY";
        state.sendAcks = true;
        return "READY";
      } catch (e) {
        ctx.output.error = String(e);
        return "ERROR";
      }
    },
  ],

  // Send acks-only response
  [
    "SEND_ACKS_ONLY",
    async (ctx) => {
      try {
        await writeFetchLine(ctx, "acknowledgments");

        const acks = ctx.state.acks ?? [];
        if (acks.length === 0) await writeFetchLine(ctx, "NAK");
        for (const oid of acks) {
          await writeFetchLine(ctx, `ACK ${oid}`);
        }

        await ctx.transport.writeFlush();
        return "ACKS_SENT";
      } catch (e) {
        ctx.output.error = String(e);
        return "ERROR";
      }
    },
  ],

  // Start sending full fetch response
  [
    "SEND_FETCH_RESPONSE",
    async (ctx) => {
      return (ctx.state as ServerV2State).sendAcks === false ? "NO_ACKS" : "SEND_ACKS";
    },
  ],

  // Send acknowledgments section
  [
    "SEND_ACKNOWLEDGMENTS",
    async (ctx) => {
      try {
        await writeFetchLine(ctx, "acknowledgments");

        for (const oid of ctx.state.acks ?? []) {
          await writeFetchLine(ctx, `ACK ${oid}`);
        }

        await writeFetchLine(ctx, "ready");
        await ctx.transport.writeDelimiter();
        return "ACKS_DONE";
      } catch (e) {
        ctx.output.error = String(e);
        return "ERROR";
      }
    },
  ],

  // Send shallow-info section
  [
    "SEND_SHALLOW_INFO",
    async (ctx) => {
      try {
        const state = ctx.state as ServerV2State;
        const req = state.fetchRequest;

        // git's send_shallow_info: only for a deepen request, a client that is shallow, or a
        // served repository that is shallow itself
        const repositoryShallow = ctx.state.repositoryShallow ?? new Set<string>();
        const byRevList = req?.deepenSince !== undefined || !!req?.deepenNot?.length;
        if (
          !req ||
          (req.deepen === 0 &&
            !byRevList &&
            req.shallow.length === 0 &&
            repositoryShallow.size === 0)
        ) {
          return "NO_SHALLOW";
        }
        // ...where a request that deepens nothing walks the whole history from the wants
        // (deepen(INFINITE_DEPTH)): the shallow commits it reaches are the client's too
        const infiniteForShallow = req.deepen === 0 && !byRevList && repositoryShallow.size > 0;
        const depth = infiniteForShallow ? INFINITE_DEPTH : req.deepen;
        // ...after send_shallow_list registered the client's shallow commits as grafts too:
        // the walk stops there and unshallows nothing
        const grafts = infiniteForShallow
          ? new Set([...repositoryShallow, ...req.shallow])
          : repositoryShallow;

        let update: ShallowUpdate;
        try {
          const deepenNot: string[] = [];
          for (const name of req.deepenNot ?? []) {
            const oid = await resolveDeepenNot(ctx.refStore, name);
            if (!oid) {
              throw new UploadPackRequestError(
                `git upload-pack: ambiguous deepen-not: deepen-not ${name}`,
              );
            }
            deepenNot.push(oid);
          }
          update = await computeShallowUpdate(ctx.repository, {
            wants: ctx.state.wants,
            clientShallow: req.shallow,
            depth,
            deepenRelative: req.deepenRelative,
            deepenSince: req.deepenSince,
            deepenNot,
            tips: [...(await ctx.refStore.listAll())].map(([, oid]) => oid),
            serverShallow: grafts,
          });
        } catch (e) {
          if (!(e instanceof UploadPackRequestError)) throw e;
          ctx.output.error = e.message;
          if (e instanceof ShallowSelectionError) {
            // send_shallow_info wrote its header before the rev-list walk died
            await writeFetchLine(ctx, "shallow-info");
            return "ERROR";
          }
          return "INVALID_REQUEST";
        }
        (state as ServerV2State).shallowUpdate = update;
        ctx.state.serverShallow = new Set(update.shallow);
        ctx.state.serverUnshallow = new Set(update.unshallow);

        await writeFetchLine(ctx, "shallow-info");

        for (const oid of update.shallow) {
          await writeFetchLine(ctx, `shallow ${oid}`);
        }
        for (const oid of update.unshallow) {
          await writeFetchLine(ctx, `unshallow ${oid}`);
        }

        await ctx.transport.writeDelimiter();
        return "SHALLOW_DONE";
      } catch (e) {
        ctx.output.error = String(e);
        return "ERROR";
      }
    },
  ],

  // Send wanted-refs section
  [
    "SEND_WANTED_REFS",
    async (ctx) => {
      try {
        const state = ctx.state as ServerV2State;
        const req = state.fetchRequest;

        if (!req || req.wantRefs.length === 0) {
          return "NO_WANTED_REFS";
        }

        await writeFetchLine(ctx, "wanted-refs");

        // git 2.45+ iterates its strmap of want-refs (hash order); before, its string list
        // (request order, a repeated want-ref listed again)
        const wanted = ctx.state.wantedRefs ?? new Map<string, string>();
        const names = ctx.config.uploadPackBefore245 ? req.wantRefs : strmapOrder(wanted.keys());
        for (const refName of names) {
          await writeFetchLine(ctx, `${wanted.get(refName)} ${refName}`);
        }

        await ctx.transport.writeDelimiter();
        return "REFS_DONE";
      } catch (e) {
        ctx.output.error = String(e);
        return "ERROR";
      }
    },
  ],

  // Send packfile
  [
    "SEND_PACKFILE",
    async (ctx) => {
      try {
        const state = ctx.state as ServerV2State;
        const req = state.fetchRequest;

        // packfile-uris <protocols>: pack-objects --uri-protocol lists the pack first, and the
        // `packfile` line follows its URIs (relay_pack_data)
        const uriProtocols = req?.packfileUriProtocols ?? [];
        if (uriProtocols.length === 0) await writeFetchLine(ctx, "packfile");

        // Export pack, cut at the shallow boundary: the new shallow commits and the client's
        // own; the parents of unshallowed commits are tips of their own
        const thin = req?.thinPack ?? false;
        const common = ctx.state.commonBase ?? new Set<string>();
        const shallow = state.shallowUpdate;
        const wants = new Set(ctx.state.wants);
        for (const oid of shallow?.extraWants ?? []) if (!common.has(oid)) wants.add(oid);
        // ...and the unshallowed commits themselves, which the client has, are edges: after
        // `--not` with the haves (send_unshallow's extra_edge_obj)
        const haves = new Set([...common, ...(shallow?.unshallow ?? [])]);
        const packShallow =
          shallow?.packShallow ?? (req?.shallow.length ? new Set(req.shallow) : undefined);
        const hook = ctx.config.uploadPack?.packObjectsHook;
        // uploadpack.blobPackfileUri: read by pack-objects for every pack it writes
        const offloaded: BlobPackfileUri[] = [];
        let exclusions: Map<string, BlobPackfileUri> | undefined;
        let configDeath: unknown;
        if (!hook && ctx.config.blobPackfileUris?.length) {
          try {
            exclusions = parseBlobPackfileUris(
              ctx.config.blobPackfileUris,
              formatOf(ctx.repository).hexLength,
            );
          } catch (error) {
            configDeath = error;
          }
        }
        const leaveOut =
          exclusions && uriProtocols.length > 0
            ? (id: string) => {
                const entry = exclusions.get(id);
                if (!entry || !offloadedByUri(entry, uriProtocols)) return false;
                offloaded.push(entry);
                return true;
              }
            : undefined;
        // create_pack_file's --progress: pack-objects' phases go to band 2 as written
        const relayProgress =
          !(req?.noProgress ?? false) && !hook && ctx.state.capabilities.has("side-band-64k");
        let progressBuffer = "";
        let packStream: AsyncIterable<Uint8Array> = configDeath
          ? failingStream(configDeath)
          : hook
            ? // uploadpack.packObjectsHook: the host's command builds the pack (create_pack_file)
              packFromHook(
                hook,
                {
                  shallow: (packShallow?.size ?? 0) > 0,
                  thin,
                  progress: !(req?.noProgress ?? false),
                  ofsDelta: req?.ofsDeltas ?? false,
                  includeTag: req?.includeTags ?? false,
                  ...(req?.filter ? { filter: req.filter } : {}),
                },
                packObjectsHookInput({
                  shallow: packShallow ?? [],
                  // send_unshallow appends the parents to want_obj
                  wants: [...ctx.state.wants, ...(shallow?.extraWants ?? [])],
                  haves: common,
                  extraEdges: shallow?.unshallow ?? [],
                }),
                (chunk) => void ctx.transport.writeSideband(2, chunk).catch(() => {}),
              )
            : ctx.repository.exportPack(wants, haves, {
                // pack-objects' --progress (unless no-progress), relayed on band 2
                ...(relayProgress
                  ? {
                      onProgressText: (text: string) => {
                        progressBuffer += text;
                      },
                      ...(ctx.config.uploadPackBefore245 ? { progressBefore244: true } : {}),
                    }
                  : {}),
                thin,
                ofsDelta: req?.ofsDeltas ?? false,
                includeTag: req?.includeTags,
                // git's pack-objects --include-tag: the visible annotated tags of packed objects
                includeTags: req?.includeTags
                  ? await includeTagCandidates(ctx.config, ctx.refStore)
                  : undefined,
                filterSpec: req?.filter ?? undefined,
                shallow: packShallow,
                ...(leaveOut ? { leaveOut } : {}),
                ...(ctx.config.memory ? { memory: ctx.config.memory } : {}),
                // upload-pack's missing_allow_promisor: a client accepted a promisor remote
                ...((ctx.output.acceptedPromisorRemotes?.length ?? 0) > 0
                  ? { missingAllowPromisor: true }
                  : {}),
              });

        if (uriProtocols.length > 0) {
          // the objects are listed before the pack's first byte: its URIs go first, then the
          // `packfile` line; a pack-objects that dies first writes neither
          const it = packStream[Symbol.asyncIterator]();
          let first: IteratorResult<Uint8Array> | undefined;
          let failure: unknown;
          // upload-pack's keep-alive while pack-objects lists: an empty band-1 packet (`0005\1`)
          const keepAliveMs = ctx.config.keepAliveMs ?? 0;
          const timer =
            keepAliveMs > 0
              ? setInterval(() => {
                  void ctx.transport.writeSideband(1, new Uint8Array(0)).catch(() => {});
                }, keepAliveMs)
              : undefined;
          try {
            first = await it.next();
          } catch (error) {
            failure = error ?? new Error("pack-objects failed");
          } finally {
            if (timer !== undefined) clearInterval(timer);
          }
          if (failure === undefined) {
            if (offloaded.length > 0) {
              await writeFetchLine(ctx, "packfile-uris");
              for (const entry of offloaded) {
                await writeFetchLine(ctx, `${entry.packHash} ${entry.uri}`);
              }
              await ctx.transport.writeDelimiter();
            }
            await writeFetchLine(ctx, "packfile");
          }
          packStream = (async function* () {
            if (failure !== undefined) throw failure;
            if (first && !first.done) yield first.value;
            while (true) {
              const next = await it.next();
              if (next.done) return;
              yield next.value;
            }
          })();
        }

        // The packfile section is side-band multiplexed (seeded as side-band-64k by the
        // server): keep-alives until the first byte, an error on band 3 after it
        const sent = await sendPackStream(ctx.transport, packStream, {
          sideband: ctx.state.capabilities.has("side-band-64k"),
          progress: relayProgress,
          progressText: () => {
            const text = progressBuffer;
            progressBuffer = "";
            return text;
          },
          keepAliveMs: ctx.config.keepAliveMs,
        });
        if (sent.ok) {
          notifyUpload(ctx.config, ctx.refStore, ctx.repository, uploadRequest(ctx), {
            common,
            packBytes: sent.bytes,
          });
          return "PACKFILE_SENT";
        }
        ctx.output.error = sent.error;
        // reported on band 3; without side-band the client must see a broken stream, not a
        // short pack
        if (sent.inBand) ctx.output.errorReported = true;
        else ctx.output.streamBroken = true;
        return "ERROR";
      } catch (e) {
        ctx.output.error = String(e);
        return "ERROR";
      }
    },
  ],

  // Handle object-info command
  [
    "HANDLE_OBJECT_INFO",
    async (ctx) => {
      try {
        const objectIds: string[] = [];
        let size = false;
        let type = false;

        // Read arguments until flush (git's cap_object_info)
        while (true) {
          const pkt = await readArgument(ctx);
          if (pkt.type === "flush") break;
          if (pkt.type === "delim") continue;
          if (pkt.type === "eof") {
            ctx.output.error = "object-info: expected flush after arguments";
            return "ERROR";
          }

          const line = pkt.text;
          // an attribute the facade cannot answer is an unknown line (as 2.43 for `type`)
          const supported = objectInfoAttributes(ctx.repository);
          if (line === "size" && supported.includes("size")) size = true;
          else if (line === "type" && supported.includes("type")) type = true;
          else if (line.startsWith("oid ")) objectIds.push(line.slice(4));
          else await writeRaw(ctx, `ERR object-info: unexpected line: '${line}'`);
        }

        // git's send_info: nothing for no oid; the attribute lines asked for (`size`, then
        // `type`); then a line per requested oid, in order, written as git writes them (no
        // newline): "<oid> <size> <type>" with the attributes asked for, "<oid> " for an
        // object it does not have; an ERR for what is not an oid
        if (objectIds.length > 0) {
          if (size) await writeRaw(ctx, "size");
          if (type) await writeRaw(ctx, "type");
          for (const oid of objectIds) {
            if (!isObjectIdOf(oid, formatOf(ctx.repository))) {
              await writeRaw(
                ctx,
                `ERR object-info: protocol error, expected to get oid, not '${oid}'`,
              );
              continue;
            }
            const info = await objectInfo(ctx, oid, size, type);
            if (info === null) {
              await writeRaw(ctx, `${oid} `);
              continue;
            }
            await writeRaw(ctx, [oid, ...info].join(" "));
          }
        }

        await ctx.transport.writeFlush();
        return "OBJECT_INFO_DONE";
      } catch (e) {
        ctx.output.error = String(e);
        return "ERROR";
      }
    },
  ],

  // Handle bundle-uri command (bundle-uri.c's bundle_uri_command): no arguments, then the
  // served repository's `bundle.*` settings as `<key>=<value>` lines and a flush
  [
    "HANDLE_BUNDLE_URI",
    async (ctx) => {
      try {
        const pkt = await readArgument(ctx);
        if (pkt.type === "data") {
          ctx.output.error = `bundle-uri: unexpected argument: '${pkt.text}'`;
          return "ERROR";
        }
        if (pkt.type !== "flush") {
          ctx.output.error = "bundle-uri: expected flush after arguments";
          return "ERROR";
        }
        for (const line of ctx.config.bundleUris ?? []) await writeRaw(ctx, line);
        await ctx.transport.writeFlush();
        return "BUNDLE_URI_DONE";
      } catch (e) {
        ctx.output.error = String(e);
        return "ERROR";
      }
    },
  ],

  // Send error
  [
    "SEND_ERROR",
    async (ctx) => {
      try {
        const errorMsg = ctx.output.error ?? "Unknown error";
        // git's packet_writer_error, then it dies: no newline, no flush; on band 3 (without
        // `ERR `) once the fetch asked for sideband-all
        if ((ctx.state as ServerV2State).fetchRequest?.sidebandAll) {
          await ctx.transport.writeSideband(3, encodeGitPath(errorMsg));
        } else {
          await writeRaw(ctx, `ERR ${errorMsg}`);
        }
        ctx.output.errorReported = true;
        return "ERROR_SENT";
      } catch (e) {
        ctx.output.error = String(e);
        return "ERROR";
      }
    },
  ],
]);

/**
 * Extended context state for V2 server operations.
 */
interface ServerV2State {
  /** READ_COMMAND consumed the flush that ends the command's (empty) arguments */
  argumentsEnded?: boolean;
  /** A command was read (stateless-rpc serves one per request) */
  commandServed?: boolean;
  fetchRequest?: FetchV2Request;
  /** The response carries an acknowledgments section ending in "ready" */
  sendAcks?: boolean;
  /** The shallow-info sent, and how the pack is cut to match it */
  shallowUpdate?: ShallowUpdate;
}

/** The current fetch command as upload-pack's hooks see it. */
function uploadRequest(ctx: ProcessContext): UploadPackRequestParts {
  const req = (ctx.state as ServerV2State).fetchRequest;
  const capabilities = new Set<string>();
  if (req?.thinPack) capabilities.add("thin-pack");
  if (req?.noProgress) capabilities.add("no-progress");
  if (req?.includeTags) capabilities.add("include-tag");
  if (req?.ofsDeltas) capabilities.add("ofs-delta");
  if (req?.deepenRelative) capabilities.add("deepen-relative");
  if (req?.waitForDone) capabilities.add("wait-for-done");
  return {
    protocolVersion: 2,
    wants: [...ctx.state.wants],
    wantRefs: new Map(ctx.state.wantedRefs ?? []),
    haves: [...(req?.haves ?? [])],
    capabilities,
    shallow: [...(req?.shallow ?? [])],
    depth: req?.deepen ?? 0,
    ...(req?.deepenSince !== undefined ? { deepenSince: req.deepenSince } : {}),
    deepenNot: [...(req?.deepenNot ?? [])],
    ...(req?.filter != null ? { filter: req.filter } : {}),
  };
}

/** The commands the v2 server implements. */
const V2_COMMANDS = new Set(["ls-refs", "fetch", "object-info", "bundle-uri"]);

/** Object formats git knows (`object-format=` of a request). */
const KNOWN_OBJECT_FORMATS = new Set(["sha1", "sha256"]);

/** The next argument line of the current command (a flush READ_COMMAND already read counts). */
/** A pack stream that fails at once (pack-objects dying before it writes anything). */
function failingStream(error: unknown): AsyncIterable<Uint8Array> {
  return {
    [Symbol.asyncIterator]: () => ({ next: () => Promise.reject(error) }),
  };
}

async function readArgument(ctx: ProcessContext): Promise<PktLineResult> {
  const state = ctx.state as ServerV2State;
  if (state.argumentsEnded) {
    state.argumentsEnded = false;
    return { type: "flush" };
  }
  return ctx.transport.readPktLine();
}

/**
 * A line of the fetch response, as git's `packet_writer_write` writes `<line>\n`: on side band 1
 * once the request asked for `sideband-all` (delimiters and flushes stay as they are).
 */
function writeFetchLine(ctx: ProcessContext, line: string): Promise<void> {
  if ((ctx.state as ServerV2State).fetchRequest?.sidebandAll) {
    return ctx.transport.writeSideband(1, encodeGitPath(`${line}\n`));
  }
  return ctx.transport.writeLine(line);
}

/** A pkt-line written as git's `packet_writer_write` does: the text, no newline added. */
function writeRaw(ctx: ProcessContext, text: string): Promise<void> {
  return ctx.transport.writePktLine(encodeGitPath(text));
}

function advertisedCapabilities(ctx: ProcessContext): string[] {
  return serverV2Capabilities(
    ctx.config.serverCapabilities,
    ctx.config.advertiseObjectInfo,
    ctx.repository,
    ctx.config.uploadPackFilter,
    {
      ...(ctx.config.allowRefInWant ? { allowRefInWant: true } : {}),
      ...(ctx.config.allowSidebandAll ? { allowSidebandAll: true } : {}),
      ...(ctx.config.blobPackfileUris?.length ? { packfileUris: true } : {}),
      ...(ctx.config.sessionId !== undefined ? { sessionId: ctx.config.sessionId } : {}),
      ...(ctx.config.bundleUris !== undefined ? { bundleUri: true } : {}),
      ...(ctx.config.promisorRemote !== undefined
        ? { promisorRemote: ctx.config.promisorRemote }
        : {}),
    },
  );
}

/**
 * The attributes object-info asks for, in git's order (size, type), or null for an object the
 * repository does not have (git 2.56's send_info looks every object up, attributes or not;
 * 2.43 only for `size`).
 */
async function objectInfo(
  ctx: ProcessContext,
  oid: string,
  size: boolean,
  type: boolean,
): Promise<string[] | null> {
  const out: string[] = [];
  if (size) {
    const objectSize = (await ctx.repository.getObjectSize?.(oid)) ?? null;
    if (objectSize === null) return null;
    out.push(String(objectSize));
  }
  if (type) {
    const objectType = await ctx.repository.getObjectType?.(oid);
    if (objectType === undefined) return null;
    out.push(objectType);
  }
  if (!size && !type && !(await ctx.repository.has(oid))) return null;
  return out;
}

/** Whether the advertisement has capability `name` (`name` or `name=<features>`). */
/**
 * The names the `promisor-remote` capability advertises: the remotes a client may accept
 * (git looks a name up among all its promisor remotes, which those with a URL are)
 */
function advertisedPromisorNames(ctx: ProcessContext): string[] {
  const info = ctx.config.promisorRemote;
  return info === undefined ? [] : parsePromisorRemoteInfo(info).remotes.map((r) => r.name);
}

function advertisesCapability(ctx: ProcessContext, name: string): boolean {
  return advertisedCapabilities(ctx).some((c) => c === name || c.startsWith(`${name}=`));
}

/** The capabilities a client may send before its command (serve.c's table, no commands). */
const CLIENT_CAPABILITIES = [
  "agent",
  "server-option",
  "object-format",
  "session-id",
  "promisor-remote",
];

/**
 * serve.c's receive_client_capability: `line` names a capability of git's table that is no
 * command (`<name>` or `<name>=<value>`), and the server advertises it.
 */
function isClientCapability(ctx: ProcessContext, line: string): boolean {
  const eq = line.indexOf("=");
  const name = eq < 0 ? line : line.slice(0, eq);
  return CLIENT_CAPABILITIES.includes(name) && advertisesCapability(ctx, name);
}

/**
 * The object a `want-ref` names, undefined for git's "unknown ref" (parse_want_ref): a name
 * refs_read_ref cannot read (`refs//hidden/x`, `refs/./hidden/x`) or a hidden ref.
 */
async function wantRefTarget(ctx: ProcessContext, refName: string): Promise<string | undefined> {
  if (
    !isValidRefName(refName, { allowOneLevel: true }) ||
    isRefHidden(refName, ctx.config.hiddenRefs, ctx.config.namespace)
  ) {
    return undefined;
  }
  return await ctx.refStore.get(refName);
}

/** Whether the advertised `<capability>=` lists `feature` (e.g. `fetch=shallow`). */
function advertisesFeature(ctx: ProcessContext, capability: string, feature: string): boolean {
  const found = advertisedCapabilities(ctx).find((c) => c.startsWith(`${capability}=`));
  return (
    found
      ?.slice(capability.length + 1)
      .split(" ")
      .includes(feature) ?? false
  );
}

/** Whether the advertised `fetch=` capability lists `feature`. */
function advertisesFetchFeature(ctx: ProcessContext, feature: string): boolean {
  return advertisesFeature(ctx, "fetch", feature);
}

/** The server's object format (its `object-format=` capability; sha1 without one). */
function serverObjectFormat(ctx: ProcessContext): string {
  const found = advertisedCapabilities(ctx).find((c) => c.startsWith("object-format="));
  return found ? found.slice("object-format=".length) : "sha1";
}
