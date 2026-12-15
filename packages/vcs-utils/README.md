# @statewalker/vcs-utils

## What it is

Low-level building blocks for a Git-compatible VCS: object formats (SHA-1 with git's collision detection, SHA-256) and other checksums, zlib compression, binary deltas in Git and Fossil formats, text diff (Myers and Histogram) and Git patch parsing, varint and pack-header encoding, POSIX regular expressions as glibc runs them, git's date parsing, URL normalisation and matching (`urlmatch.c`), EWAH bitmaps, progress reporting, byte-stream helpers, caches, a `FilesApi` abstraction (with portable mounted, simulated-symlink and shared-permission wrappers), and MessagePort RPC. Everything works on `Uint8Array` and `AsyncIterable<Uint8Array>`.

## Why it exists

Higher packages (`@statewalker/vcs-core`, the stores, the transports) all need the same byte-level algorithms, and they must run in browsers, workers and Node.js. This package holds those algorithms in one place and uses only Web Platform APIs (`crypto.subtle`, `CompressionStream`, `MessageChannel`) plus pure-JS pako. No `node:*` imports. Platform-specific speedups live in other packages (for Node.js: `@statewalker/vcs-utils-node`) and are plugged in through setters, so a browser bundle never pulls them in.

The output is byte-compatible with Git: object hashes, zlib streams and pack deltas can be read by Git, and Git's can be read here.

## How to use it

```bash
pnpm add @statewalker/vcs-utils
```

No peer dependencies. SHA-1 is this package's own, a port of git's sha1dc (WebAssembly where the runtime compiles it, JavaScript elsewhere); SHA-256 and SHA-512/256 use `@noble/hashes`.

| Import path | Contents |
|-------------|----------|
| `@statewalker/vcs-utils` | Re-exports `cache`, `compression`, `diff`, `encoding`, `hash`, `streams`, plus modules without a subpath of their own: collections (`OrderedMap`, `insertSorted`, `insertByTimestamp`), date (`parseGitDate`, `approxidateCareful`, `formatRfc2822Date`, `localTimeIsDst`, ...), EWAH bitmaps (`EwahBitmap`, `RawBitmap`), ids (`randomHexId`, `timestampedId`), progress (`ProgressMonitor`, `startProgress`, `withProgress`), regex (`compilePosixRegex`, `PosixRegexError`) and url (`urlParse`, `normalizeUrl`, `matchUrls`, `urlMatchedEntries`, ...). Does not include `files`, `ports` or `pack`. |
| `@statewalker/vcs-utils/compression` | `deflate`, `inflate` (streams), `compressBlock`, `decompressBlock`, `decompressBlockPartial`, `createInflater`, `createInflaterPool`, `TruncatedStreamError`, `InflateError`, `setCompressionUtils`, `CompressionError`, pako and stream helpers |
| `@statewalker/vcs-utils/hash` | All of the `hash/*` entries below, plus `fnv1aHash`, `sha256` (async one-shot), `md5`/`md5Hex` (HTTP Digest only), `sha256Hex`/`sha512_256Hex`, and the object formats: `ObjectFormat`, `SHA1_OBJECT_FORMAT`, `SHA256_OBJECT_FORMAT`, `objectFormatByName`, `isHexObjectId`, `isNullObjectId`, `UnsupportedObjectFormatError`, ... |
| `@statewalker/vcs-utils/hash/hasher` | `Hasher`, `createSha1` (with collision detection), `createSha1Unsafe` (without, for file checksums), `createSha256`, `sha1Of`, `Sha1CollisionError` |
| `@statewalker/vcs-utils/hash/sha1` | `sha1` (async one-shot, Web Crypto where present: no collision detection, so not for object ids) |
| `@statewalker/vcs-utils/hash/crc32` | `crc32`, `CRC32` |
| `@statewalker/vcs-utils/hash/fossil-checksum` | `FossilChecksum` |
| `@statewalker/vcs-utils/hash/rolling-checksum` | `RollingChecksum`, `JgitRollingHash` and related helpers |
| `@statewalker/vcs-utils/hash/strong-checksum` | `StrongChecksum` |
| `@statewalker/vcs-utils/hash/utils` | `bytesToHex`, `hexToBytes` (throws on odd length or a non-hex character) |
| `@statewalker/vcs-utils/diff` | Binary deltas (`createDeltaRanges`, `createFossilLikeRanges`, `createDelta`, `applyDelta`, `deltaToGitFormat`, `applyGitDelta`, `DeltaError`, `createGitDeltaIndex`, `encodeGitDelta`, `parseGitDelta`, ...), text diff (`xdiff`, `unifiedDiff`, `unifiedDiffHunks`, `diffLineCounts`, `userdiffFindFunction`, `mergeLines`, `RawText`, `MyersDiff`, ...), Git patches (`Patch`, `FileHeader`, `PatchApplier`, ...) |
| `@statewalker/vcs-utils/encoding` | Git varints: `readVarint`, `writeVarint`, `readOfsVarint`, `writeOfsVarint`, `readPackHeader`, `writePackHeader` |
| `@statewalker/vcs-utils/streams` | `collect`, `toArray`, `concat`, `mapStream`, `toLines`, `toChunks`, `splitStream`, `slice`, `readHeader` (with a required `maxLength`), `readPrefix`, `BufferedByteReader`, streaming request bodies (`requestBody`, `fetchWithRequestBody`, `shouldStreamRequestBody`, `toReadableStream`, ...), port streams (`writeStream`, `readStream`, `createPortStream`, ...) |
| `@statewalker/vcs-utils/cache` | `LRUCache` |
| `@statewalker/vcs-utils/files` | `FilesApi` type, `createInMemoryFilesApi`, `AtomicFiles` and `atomicFilesOver` (lock-file primitives), `readFile`, `readText`, `tryReadText`, `readAt`, `readRange`, path helpers, `FileMode`, `createSubtreeFilesApi` and `createMountedFilesApi`, `createSymlinkFilesApi` (simulated links over any FilesApi), `followFilesLinks`/`resolveFilesLinks`/`physicalFilesPath` (a path with its links followed through `lstat`/`readlink`, as `realpath(3)`), `lstatKind`, `withSharedPerm` and `parseSharedRepository` (`core.sharedRepository`), `withReadOnlyObjectFiles` (object and pack files written 0444, as git writes them) |
| `@statewalker/vcs-utils/ports` | Request/response over `MessagePort`: `callPort`, `listenPort`, `callBidi`, `listenBidi`, `send`, `receive`, `sendIterator`, `receiveIterator`, `ioSend`, `ioHandle`, ... |
| `@statewalker/vcs-utils/pack` | Pack helpers: `parsePackHeader`, `computeObjectId`, `computeObjectIdFromStream`, `SizeMismatchError`, `packTypeToString`, async varint readers |

## Examples

### Hash a Git object

```typescript
import { computeObjectId, computeObjectIdFromStream } from "@statewalker/vcs-utils/pack";

const content = new TextEncoder().encode("hello\n");
await computeObjectId("blob", content);
// "ce013625030ba8dba906f756967f9e9ca394464a", the id `git hash-object` prints

// A file too large to hold: hash it as it streams, in one pass.
const size = (await files.stats(path))?.size;
if (size === undefined) throw new Error(`no such file: ${path}`);
const id = await computeObjectIdFromStream("blob", size, files.read(path));
```

A git object id is the SHA-1 of `"<type> <size>\0"` followed by the content, so the stream form needs the size before the first byte. If the stream ends early, or runs past the declared size, it rejects with `SizeMismatchError` (`declared`, `actual`). An overrun is caught at the first chunk that crosses the size, nothing after it is pulled, and `actual` (above `declared`) counts up to that chunk.

The stream form takes an optional fourth argument, a factory for the incremental hasher (`createSha1` by default), for callers that make the hash configurable:

```typescript
import { createSha1 } from "@statewalker/vcs-utils/hash/hasher";

await computeObjectIdFromStream("blob", size, files.read(path), createSha1);
```

`computeObjectId` takes an optional third argument, the object format (`SHA256_OBJECT_FORMAT` from `@statewalker/vcs-utils/hash`; SHA-1 by default). A SHA-1 id is always computed with this package's sha1dc hasher, never Web Crypto, because Web Crypto's SHA-1 detects no collision attack; a SHA-256 id of 64 KiB or more goes through Web Crypto where the runtime has it.

### Incremental SHA-1

```typescript
import { bytesToHex, createSha1 } from "@statewalker/vcs-utils/hash";

const h = createSha1().update(part1);
const forked = h.clone().update(otherTail); // the shared prefix is hashed once
h.update(part2);
bytesToHex(h.digest());
```

`createSha1()` returns a `Hasher`: `update(bytes)` (chainable), `digest()` and `clone()`. Read `digest()` once; the hasher is spent after it and every later call throws, so `clone()` first if the state is still needed. For a buffer already in memory, `await sha1(bytes)` from `@statewalker/vcs-utils/hash/sha1` uses Web Crypto where the runtime has it and the portable hasher elsewhere; Web Crypto detects no collision, so use it for checksums, not object ids.

### Collision detection and object formats

```typescript
import { createSha1, SHA256_OBJECT_FORMAT, Sha1CollisionError } from "@statewalker/vcs-utils/hash";

declare const shattered: Uint8Array; // one of the SHAttered PDFs
try {
  createSha1().update(shattered).digest();
} catch (error) {
  if (error instanceof Sha1CollisionError) console.log(error.message);
  // "SHA-1 appears to be part of a collision attack: 38762cf7..."
}

SHA256_OBJECT_FORMAT.hexLength;   // 64
SHA256_OBJECT_FORMAT.emptyTreeId; // "6ef19b41..."
```

`createSha1()` is a port of git's sha1dc: its `digest` throws `Sha1CollisionError`, with git's message, when the data carries the blocks of a known collision attack (SHAttered, Shambles). Object ids are hashed with it. `createSha1Unsafe()` skips the detection; it is meant for checksums of files whose content is not an object id (pack, idx, index and commit-graph trailers), which a default git build also checks, so using the unsafe hash there is a deliberate divergence for speed.

An `ObjectFormat` is git's `struct git_hash_algo`: the raw and hex id lengths, the null id, the empty tree and blob ids, the commit signature header, `createHasher()` (sha1dc for SHA-1), `createUnsafeHasher()`, `hashObject(header, body)` and a one-shot `digest`. Code that a SHA-256 repository reaches asks its repository's format for these instead of hard-coding 40 or 20.

### Incremental SHA-256

```typescript
import { bytesToHex, createSha256 } from "@statewalker/vcs-utils/hash";

const h = createSha256();
for await (const chunk of files.read("/weights.bin")) h.update(chunk);
const oid = bytesToHex(h.digest()); // the Git LFS object id
```

Web Crypto's `subtle.digest` is one-shot: it needs the whole input in one buffer. `createSha256()` is the same `Hasher` as `createSha1()`, so a large object is hashed chunk by chunk as it streams, in a few hundred bytes of state. Git LFS uses it for its object ids.

### Compress and decompress

```typescript
import {
  compressBlock,
  decompressBlock,
  deflate,
  inflate,
  streamFromBuffer,
} from "@statewalker/vcs-utils/compression";
import { collect } from "@statewalker/vcs-utils/streams";

const input = new TextEncoder().encode("Some content to compress");

// Whole buffers (zlib format by default; pass { raw: true } for raw DEFLATE)
const packed = await compressBlock(input);
const restored = await decompressBlock(packed);

// Streams (any AsyncIterable<Uint8Array>)
const packedStream = deflate(streamFromBuffer(input));
const restored2 = await collect(inflate(packedStream));
```

### Find where each compressed stream ends

```typescript
import { createInflater } from "@statewalker/vcs-utils/compression";

// A pack: zlib streams back to back, no lengths. Inflate one and keep the rest.
const inf = createInflater();
let rest: Uint8Array = new Uint8Array(0);
const output: Uint8Array[] = [];
for (const chunk of chunks) {
  const { out, done, consumed } = inf.push(chunk);
  output.push(...out);
  if (done) {
    rest = chunk.subarray(consumed); // the next object starts here
    break;
  }
}
inf.end(); // throws TruncatedStreamError if the input ran out first
```

Chunks can be split anywhere, even inside the zlib header or the Adler-32 trailer, and each byte is inflated once. A stream is `done` only after its checksum is read and verified. Input that runs out first makes `end()` throw `TruncatedStreamError`, and a corrupt stream makes `push` throw `InflateError`; both extend `CompressionError`. Pass `{ raw: true }` for raw DEFLATE.

`decompressBlockPartial(buffer)` is the same thing for a buffer in memory: it returns `{ data, bytesRead }` and ignores what follows the stream.

### Create and apply a binary delta

```typescript
import {
  applyDelta,
  applyGitDelta,
  createDelta,
  createDeltaRanges,
  deltaToGitFormat,
  mergeChunks,
} from "@statewalker/vcs-utils/diff";

const base = new TextEncoder().encode("Original file content, long enough to match blocks.");
const target = new TextEncoder().encode("Original file content, long enough to match blocks. With additions.");

// Ranges say which parts of target are copied from base and which are new
const delta = [...createDelta(base, target, createDeltaRanges(base, target))];

// Apply directly
const rebuilt = mergeChunks(applyDelta(base, delta));

// Or serialize to Git's pack delta format and apply that
const gitDelta = deltaToGitFormat(base.length, delta);
const rebuilt2 = applyGitDelta(base, gitDelta);
```

### Encode and apply git pack deltas

```typescript
import { applyGitDelta, createGitDeltaIndex, encodeGitDelta } from "@statewalker/vcs-utils/diff";

const index = createGitDeltaIndex(base); // index a base once, try many targets against it
const delta = encodeGitDelta(index, target, target.length / 2); // undefined if not worth it
if (delta) applyGitDelta(base, delta, maxObjectSize); // equals target
```

`encodeGitDelta` writes git's own delta format (diff-delta.c): native `git index-pack` accepts packs carrying these deltas. `applyGitDelta` makes the checks git's patch-delta.c makes, but all of them before it allocates: a copy past the end of the base, a truncated operand, the reserved instruction 0, or sizes that do not match throw `DeltaError`. A small delta can still describe a large result, so pass `maxSize` when the delta comes from an untrusted source.

### Diff two texts line by line

```typescript
import { MyersDiff, RawText, RawTextComparator } from "@statewalker/vcs-utils/diff";

const a = new RawText("line1\nline2\nline3\n");
const b = new RawText("line1\nmodified\nline3\n");

for (const edit of MyersDiff.diff(RawTextComparator.DEFAULT, a, b)) {
  // REPLACE: lines 1-2 -> 1-2 (0-based, end exclusive)
  console.log(`${edit.getType()}: lines ${edit.beginA}-${edit.endA} -> ${edit.beginB}-${edit.endB}`);
}
```

For text the way git shows it, use the port of git's xdiff. `unifiedDiff` prints the hunks of `git diff` byte for byte: the same changes (myers, minimal, patience or histogram, the indent heuristic), the same hunk grouping (context, inter-hunk context, `-W`), whitespace options (`-w`, `-b`, `--ignore-space-at-eol`, `--ignore-cr-at-eol`, `--ignore-blank-lines`) and function lines in hunk headers, by default or from a builtin diff driver's pattern:

```typescript
import { unifiedDiff, userdiffFindFunction } from "@statewalker/vcs-utils/diff";

const body = unifiedDiff(before, after, {
  context: 3,
  indentHeuristic: true,
  ignoreWhitespaceChange: true,
  findFunction: userdiffFindFunction("python"),
});
// "@@ -10,7 +10,8 @@ def parse(self, text):\n ..." as bytes
```

`xdiff` gives the changes themselves, `diffLineCounts` the added and deleted lines of the diffstat, and `xdiffHunks` the changes `git blame` compares with.

Diff drivers' patterns are POSIX regular expressions that git hands to glibc, and `compilePosixRegex` matches them the same way, on bytes: the leftmost and then longest match (`^(a|ab)` takes `ab`), subexpressions placed as glibc places them, back-references, `a{,2}`, `\s` without byte 0xA0, case folding of ASCII letters only, and the same patterns refused. It runs in time linear in the subject for patterns without back-references, where a backtracking `RegExp` can take exponential time:

```typescript
import { compilePosixRegex } from "@statewalker/vcs-utils";

const re = compilePosixRegex("^[ \t]*(def|class)[ \t]+([A-Za-z_]+)", { extended: true });
const m = re.exec(new TextEncoder().encode("  def parse(self):"));
// { start: 0, end: 11, groups: [[2, 5], [6, 11]] }
```

Before diffing, check whether the content is binary. Git calls content binary when a NUL byte appears in its first 8000 bytes, and `RawText.isBinary` looks at those bytes only (`RawText.BINARY_PROBE_LENGTH`), so a prefix is enough:

```typescript
import { RawText } from "@statewalker/vcs-utils/diff";
import { readPrefix } from "@statewalker/vcs-utils/streams";

const head = await readPrefix(content, RawText.BINARY_PROBE_LENGTH); // stops pulling after 8000 bytes
if (RawText.isBinary(head)) console.log("Binary files differ");
```

### CRC32

```typescript
import { crc32 } from "@statewalker/vcs-utils/hash/crc32";

const checksum = crc32(new Uint8Array([1, 2, 3, 4, 5])); // number
```

### LRU cache

```typescript
import { LRUCache } from "@statewalker/vcs-utils/cache";

// maxSize in bytes (default 50 MB), maxEntries (default 500), optional sizeOf(value)
const cache = new LRUCache<string, Uint8Array>(10 * 1024 * 1024, 100);
cache.set("key1", new Uint8Array(16));
cache.get("key1");
cache.has("key1");
```

The entry is evicted when either limit is exceeded. Without `sizeOf`, the size of a `Uint8Array` value is its byte length.

### Stream helpers

```typescript
import { collect, concat, mapStream, toLines } from "@statewalker/vcs-utils/streams";

const bytes = await collect(source);        // AsyncIterable<Uint8Array> -> Uint8Array
const joined = concat(chunkA, chunkB);      // two arrays -> one
for await (const line of toLines(source)) { // decoded strings, LF or CRLF
  console.log(line);
}
const doubled = mapStream([1, 2, 3], (n) => n * 2);
```

### Stream a request body

```typescript
import { fetchWithRequestBody, shouldStreamRequestBody } from "@statewalker/vcs-utils/streams";

const response = await fetchWithRequestBody(
  () => store.read(id), // called again if the body must be resent collected
  (init) => fetch(url, { method: "PUT", headers, ...init }),
  shouldStreamRequestBody(),
);
```

`fetchWithRequestBody` sends the chunks as a `ReadableStream` with `duplex: "half"`, pulling each chunk only when the request reads it. Node, Deno and Bun stream such bodies; browsers collect by default (`shouldStreamRequestBody()` is false there), because Firefox and Safari cannot stream request bodies and Chromium does only over HTTP/2. When a streamed request is refused with a `TypeError` before its body was read, it is sent once more with a collected body. Git pushes (`vcs-transport`) and Git LFS uploads (`vcs-transport-lfs`) both send their bodies this way.

### Random ids on every origin

```typescript
import { randomHexId, timestampedId, timestampOfId } from "@statewalker/vcs-utils";

randomHexId();            // 16 random bytes as hex
const token = timestampedId(); // "<ms, base 36>-<randomHexId()>"
timestampOfId(token);     // when it was made; undefined for other strings
```

Both use `crypto.getRandomValues`, because `crypto.randomUUID` is missing on non-secure browser origins. Stores name temporaries with `timestampedId` so that a sweep after a crash can tell an old leftover from a write in progress.

### In-memory files

```typescript
import { createInMemoryFilesApi, readText } from "@statewalker/vcs-utils/files";

const files = createInMemoryFilesApi({ "/docs/readme.txt": "hello" });
const text = await readText(files, "/docs/readme.txt");
```

For a disk-backed `FilesApi` in Node.js, use `createNodeFilesApi()` from `@statewalker/vcs-utils-node/files`.

### Paths that are not UTF-8

```typescript
import { compareGitPaths, decodeGitPath, encodeGitPath } from "@statewalker/vcs-utils/encoding";

const name = decodeGitPath(new Uint8Array([0x63, 0x61, 0x66, 0xe9])); // "caf\udce9"
encodeGitPath(name);                    // the four bytes again
["caf\udce9", "café"].sort(compareGitPaths); // ["café", "caf\udce9"]: git's byte order
```

Git paths are bytes, and a tree or index made elsewhere can name a file `caf\xe9.txt` (latin-1). Paths are strings in this code, so trees, the index and diff output read and write them through this pair: valid UTF-8 decodes as usual, and each byte that is not part of a valid UTF-8 sequence becomes a lone surrogate U+DC80..U+DCFF (Python's `surrogateescape`). A UTF-8 path is the same string as before; a name that is not keeps its bytes when written back, so tree and index ids do not change, and it is printed as git prints it (`"caf\351.txt"` with `core.quotePath`). `compareGitPaths` sorts as git does (by bytes) without encoding paths that differ in plain characters.

On a host whose file names are bytes, the Node `FilesApi` (`@statewalker/vcs-utils-node/files`) writes and lists such a name as its original bytes. A host whose names are Unicode text cannot hold it: the browser file system APIs (OPFS, File System Access) take well-formed strings and store U+FFFD for each escaped byte, and the macOS and Windows file systems refuse or rewrite names that are not valid Unicode (Node then reports the error of the write). Trees, the index and commits keep the bytes there too; only the worktree file has another name.

```typescript
import { decodeGitPatternFile, unquoteGitPath } from "@statewalker/vcs-utils/encoding";

decodeGitPatternFile(gitignoreBytes);                // "caf\udce9.txt\n" for a latin-1 rule
unquoteGitPath(new TextEncoder().encode('"caf\\351.txt"')); // { path: "caf\udce9.txt", end: 13 }
```

Pattern files are bytes as well. `.gitignore`, `info/exclude`, `core.excludesFile`, `.gitattributes` and `diff.orderFile` are read through the same escapes (`decodeGitPatternFile` also skips a leading BOM, as git does), so a rule written in latin-1 matches the path bytes git matches: `caf\xe9.txt` or `*\xe9*` ignores `caf\xe9.txt` and never the UTF-8 `café.txt`. `unquoteGitPath` is git's `unquote_c_style`; the patch parser reads C-quoted names (`"a/caf\351.txt"`) with it and raw names (`core.quotePath=false`) as their bytes, so a parsed path is the string trees and the index hold.

Text that commands print holds paths too. `DiffCommand.callText()`, `DiffFormatter.toString()` and `formatStatusPorcelain(status, version, { quotePath: false })` decode their bytes the same way: a byte that is not UTF-8 is an escape, never U+FFFD, so `encodeGitPath(text)` gives git's output bytes, and a path cut from the text is the path itself. A SQL store keeps such names in its TEXT columns escaped (`toSqlPath` in `@statewalker/vcs-store-sql`), because drivers turn lone surrogates into U+FFFD; JSON (the key-value stores) writes them as `\udce9` escapes and reads them back unchanged.

```typescript
import { foldAsciiCase } from "@statewalker/vcs-utils/encoding";

foldAsciiCase("README.Md"); // "readme.md"
foldAsciiCase("\u00c9.TXT"); // "\u00c9.txt": É is no ASCII letter, it stays
```

Matching compares bytes where git does. The literal prefix and `*suffix` shortcuts of ignore and attribute patterns compare the pattern's bytes with the path's, so a rule holding half of a UTF-8 sequence (`caf\xc3*`, `*\xa9`) takes the UTF-8 `café` as git does; `wildmatch` works on bytes throughout. With `core.ignoreCase` (ignore rules, attributes) and for `:(icase)` pathspecs, case folds as git folds it, ASCII letters only (`foldAsciiCase`: git's `tolower` and `strncasecmp`), so `*.TXT` takes `a.txt` and `É` never takes `é`. The checks that stand in for a case-folding filesystem (`.git` under HFS+/NTFS spellings, checkout collisions, simulated links) keep their own folding.

Files that name git directories are paths too: a `.git` file's `gitdir:` (worktrees and submodules), a `.git` symbolic link's target, `commondir`, and the `gitdir` back-pointer a new worktree gets are read and written as their bytes. A configuration file is read and written the same way, so a value that is no UTF-8 (`core.worktree = /srv/caf\xe9`) keeps its bytes when the file is rewritten.

Ref names are git bytes too. git's `check_refname_format` allows bytes from 0x80 up, so a branch named in latin-1 is legal there, and the git-format ref stores (`@statewalker/vcs-store-files`: loose refs, packed-refs, symbolic refs, reftables, reflogs) read names through `decodeGitPath` and write them through `encodeGitPath`. `isValidRefName` (`@statewalker/vcs-core`) accepts the escapes U+DC80..U+DCFF and refuses any other lone surrogate, and `compareRefNames` sorts by bytes. The transport (`@statewalker/vcs-transport`) carries them the same way on the wire: pkt-line payloads (advertisements, `ls-refs` answers, `symref` targets, `want-ref`, push commands, report-status and push certificates) decode with `decodeGitPath` and encode with `encodeGitPath`, so `refs/heads/caf\xe9` is fetched, listed and pushed under its own bytes. The SQL ref store still reads ref names as UTF-8 text: its drivers turn lone surrogates into U+FFFD.

### RPC over a MessagePort

```typescript
import { callPort, listenPort } from "@statewalker/vcs-utils/ports";

const { port1, port2 } = new MessageChannel();
port1.start();
port2.start();

const stop = listenPort(port2, async ({ a, b }: { a: number; b: number }) => a + b);
const sum = await callPort<{ a: number; b: number }, number>(port1, { a: 1, b: 2 }, { timeout: 5000 });
stop();
```

Byte streams with backpressure over a port (`writeStream`, `readStream`, `createPortStream`) are described in [docs/PORT-STREAM.md](docs/PORT-STREAM.md).

## Internals

### Why compression is replaceable

`deflate` and `inflate` default to the Web `CompressionStream` / `DecompressionStream` API, which every current runtime has. `compressBlock` and `decompressBlock` run the same streams over one buffer. `deflate` pulls its input as the compressor takes it; a consumer that stops early closes the source (without waiting for one that is stalled), and an error from the source comes out unchanged, compressor errors as `CompressionError`. `setCompressionUtils(partial)` replaces any subset of the five functions process-wide (for example in a test). Nothing registers itself on import, and no package ships a non-portable set.

### Why partial decompression uses pako

Git pack files concatenate zlib streams, and an entry header gives only the uncompressed size, so the reader has to know how many compressed bytes each object used. Neither `DecompressionStream` nor Node's zlib reports that. pako's low-level inflate does: when it reaches the end of a stream, its input position is exactly the first byte after it. The push inflater (`createInflater`) and `decompressBlockPartial` are built on that; it is the only reason pako is a dependency.

Inflate states are pooled, as in JGit's `InflaterCache`. When a stream ends, fails or is found truncated, its state is reset and kept for the next one (at most 4 idle per format), and its reference to the caller's input is dropped. Reusing state makes small objects about 3× faster to inflate. Output is copied out of one shared 64 KiB buffer rather than returned as views of it, so kept output never pins a large buffer. `createInflaterPool()` gives a private pool, for tests or isolation.

### Why `files`, `ports` and `pack` are not in the root export

`diff` exports a `FileMode` interface (for patches) and `files` exports a `FileMode` constant (Git mode numbers). Putting both in the root would collide, so `files` is only reachable through its subpath. `ports` and `pack` are likewise subpath-only.

### Deltas are built in two steps

Delta creation is split into two steps. A range generator (`createDeltaRanges`, or `createFossilLikeRanges` with a rolling checksum) decides which target bytes are copied from the source. `createDelta` turns ranges into `Delta` records (`start`, `copy`, `insert`, `finish` with a Fossil checksum). Those records can be applied directly or serialized to Git's pack delta format (`deltaToGitFormat`, `serializeDeltaToGit`) or to Fossil's format (`serializeDeltaToFossil`).

### What breaks, and the error you see

- Compression: `CompressionError` with `Compression failed: ...`, `Decompression failed: ...` or `Partial decompression failed: ...`, wrapping `Web compression failed: ...` or `Pako ... failed: ...` from the underlying implementation.
- Git deltas: `applyGitDelta` throws `DeltaError`: `delta base length mismatch: expected N, got M` when the base is the wrong object; `copy [a, b) beyond base of N`, `insert truncated`, `delta instruction 0 is reserved`, `delta result longer than declared` and the like for a corrupt delta. `applyDelta` throws `Checksum mismatch: expected X, got Y` when the rebuilt bytes do not match.
- Varints and pack headers: `Truncated varint`, `Truncated pack header`, `Invalid pack signature: 0x...`, `Unsupported pack version: N`.
- `callPort` rejects with `Call timeout. CallId: "..."` after `timeout` ms (default 1000). `callPort` and `listenPort` attach listeners with `addEventListener`, which does not start a native `MessagePort`: call `port.start()` yourself, or every call ends in that timeout.
- Port streams: `Timeout waiting for acknowledgement` when the receiver does not ACK within `ackTimeout`.

### The diff, patch and delta code follows JGit

Line diffs, the unified diff and line merges follow git's xdiff (`xdiff`, `unifiedDiff`, `mergeLines`). The generic sequence diff (`MyersDiff`, `RawText`, `RawTextComparator`, `Edit`), the patch parser and applier and the rolling hash follow Eclipse JGit's implementations, so their edge cases (whitespace modes, binary hunks) behave as JGit does. Git pack deltas follow git itself: `encodeGitDelta` is diff-delta.c byte for byte and `applyGitDelta` makes patch-delta.c's checks.

### Dependencies

- `@noble/hashes`: incremental SHA-256 and SHA-512/256 (audited, dependency-free, runs in every JavaScript runtime). SHA-1 with collision detection is implemented here (`hash/hasher/sha1-fast.ts`, `sha1-wasm.ts`, `sha1dc.ts`; tables generated from git's `sha1dc/ubc_check.c` by `scripts/generate-sha1dc.mjs`) behind the same `Hasher` interface, and so is MD5 (`hash/md5`, used only by HTTP Digest authentication).
- `pako`: partial zlib decompression with byte accounting (see above), and an alternative pure-JS compression set (`createPakoCompression`, whose `deflate` and `inflate` push each chunk through pako's `Deflate` / `Inflate` and yield its output as it comes, never holding a whole stream).
- `@statewalker/webrun-files-mem`: backs `createInMemoryFilesApi`. The `FilesApi` interface itself is declared in this package (`src/files/files-api.ts`) and matches the one implemented by the `@statewalker/webrun-files*` packages.
- `@statewalker/webrun-files`: path normalisation for the in-memory FilesApi and the ordered merge of listings in `createMountedFilesApi`.

Tests: `pnpm --filter @statewalker/vcs-utils test` (Node) and `pnpm --filter @statewalker/vcs-utils test:browser` (Playwright).

## License

MIT
