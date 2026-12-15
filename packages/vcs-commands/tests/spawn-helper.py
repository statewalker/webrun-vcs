# The spawn helper of spawn-helper-setup.ts, in Python: the same protocol and the same results as
# spawn-helper.mjs (Node's spawnSync), but Python's subprocess spawns with vfork, so each child
# costs about 2 ms instead of 3 (statewalker/webrun-vcs#880). The setup prefers it when python3
# runs; spawn-helper.test.ts compares its results with Node's own spawnSync.
#
# What it reproduces of spawnSync: the program looked up on the PATH of the environment given,
# cwd, env, input, stdio "pipe"/"ignore", `shell` (`/bin/sh -c <command and arguments>`, or the
# shell named), `timeout` and `killSignal` (the child killed, error ETIMEDOUT), `maxBuffer`
# (the error ENOBUFS; the child killed with `killSignal` once a stream has read past the limit, as
# Node does, so a child that exits first keeps its status), spawn
# errors (ENOENT, EACCES, ...) with Node's fields, and a status or a signal name.
import errno
import json
import os
import selectors
import signal
import struct
import subprocess
import sys
import time

requests_path, responses_path = sys.argv[1], sys.argv[2]
requests = os.open(requests_path, os.O_RDONLY)
sys.stdout.write("ready\n")
sys.stdout.flush()
responses = os.open(responses_path, os.O_WRONLY)


def read_exactly(n):
    chunks = []
    while n > 0:
        chunk = os.read(requests, min(n, 1 << 20))
        if not chunk:
            return None
        chunks.append(chunk)
        n -= len(chunk)
    return b"".join(chunks)


def write_all(data):
    view = memoryview(data)
    while view:
        written = os.write(responses, view)
        view = view[written:]


def signal_number(value):
    if isinstance(value, int):
        return value
    return int(getattr(signal, value or "SIGTERM"))


def collect(child, input_bytes, timeout, max_buffer, kill_signal, unlimited=()):
    """Node's spawnSync loop: feed the input, read both pipes, and kill the child with
    `kill_signal` once a stream has read past `max_buffer` (ENOBUFS; the chunk that went past it
    kept, the pipes closed, the rest of the output lost) or the timeout ran out (ETIMEDOUT), the
    pipes closed or not. Streams in `unlimited` (the caller's "inherit") have no limit; a write the
    child's closed stdin refuses is Node's EPIPE, the output still read."""
    deadline = None if timeout is None else time.monotonic() + timeout
    limit = None if max_buffer is None or max_buffer == float("inf") else max_buffer
    chunks = {child.stdout: [], child.stderr: []}
    sizes = {child.stdout: 0, child.stderr: 0}
    selector = selectors.DefaultSelector()
    for pipe in (child.stdout, child.stderr):
        if pipe is not None:
            os.set_blocking(pipe.fileno(), False)
            selector.register(pipe, selectors.EVENT_READ)
    pending = memoryview(input_bytes or b"")
    if child.stdin is not None:
        if pending:
            os.set_blocking(child.stdin.fileno(), False)
            selector.register(child.stdin, selectors.EVENT_WRITE)
        else:
            child.stdin.close()
    timed_out = overflowed = broken_pipe = False
    while selector.get_map():
        wait = None if deadline is None else deadline - time.monotonic()
        if wait is not None and wait <= 0:
            timed_out = True
            break
        for key, _ in selector.select(wait):
            pipe = key.fileobj
            if pipe is child.stdin:
                try:
                    pending = pending[os.write(pipe.fileno(), pending[:65536]):]
                except BrokenPipeError:
                    broken_pipe = True
                    pending = pending[:0]
                if not pending:
                    selector.unregister(pipe)
                    pipe.close()
                continue
            data = os.read(pipe.fileno(), 65536)
            if not data:
                selector.unregister(pipe)
                continue
            chunks[pipe].append(data)
            sizes[pipe] += len(data)
            if limit is not None and sizes[pipe] > limit and pipe not in unlimited:
                overflowed = True
                break
        if overflowed:
            break
    if timed_out or overflowed:
        try:
            child.send_signal(kill_signal)
        except ProcessLookupError:
            pass
    for key in list(selector.get_map().values()):
        selector.unregister(key.fileobj)
        key.fileobj.close()
    selector.close()
    for pipe in (child.stdin, child.stdout, child.stderr):
        if pipe is not None and not pipe.closed:
            pipe.close()
    if not (timed_out or overflowed) and deadline is not None:
        try:
            child.wait(timeout=max(0.0, deadline - time.monotonic()))
        except subprocess.TimeoutExpired:
            timed_out = True
            try:
                child.send_signal(kill_signal)
            except ProcessLookupError:
                pass
    child.wait()

    def joined(pipe):
        return None if pipe is None else b"".join(chunks[pipe])

    return timed_out, overflowed, broken_pipe, joined(child.stdout), joined(child.stderr)


def run(header, input_bytes):
    file = header["file"]
    args = list(header["args"])
    options = header["options"]
    shell = options.get("shell")
    if shell:
        command = " ".join([file] + args)
        argv = [shell if isinstance(shell, str) else "/bin/sh", "-c", command]
        node_file = argv[0]
        spawnargs = argv[1:]
    else:
        argv = [file] + args
        node_file = file
        spawnargs = args
    stdio = options.get("stdio") or ["pipe", "pipe", "pipe"]

    def stream(i):
        return subprocess.PIPE if stdio[i] == "pipe" else subprocess.DEVNULL

    env = {k: str(v) for k, v in (options.get("env") or {}).items()}
    max_buffer = options.get("maxBuffer", 1024 * 1024)
    timeout = options.get("timeout")
    timeout = timeout / 1000 if timeout else None
    kill_signal = signal_number(options.get("killSignal"))
    reply = {"pid": 0, "status": None, "signal": None, "error": None, "output": False}
    try:
        child = subprocess.Popen(
            argv,
            cwd=options.get("cwd"),
            env=env,
            stdin=subprocess.PIPE if input_bytes is not None and stdio[0] == "pipe" else stream(0),
            stdout=stream(1),
            stderr=stream(2),
        )
    except OSError as e:
        code = errno.errorcode.get(e.errno, "UNKNOWN")
        reply["error"] = {
            "message": "spawnSync %s %s" % (node_file, code),
            "code": code,
            "errno": -e.errno,
            "syscall": "spawnSync " + node_file,
            "path": node_file,
            "spawnargs": spawnargs,
        }
        return reply, None, None
    header["started"] = True
    reply["pid"] = child.pid
    reply["output"] = True
    inherited = options.get("inherited") or [False, False, False]
    unlimited = tuple(
        pipe for pipe, i in ((child.stdout, 1), (child.stderr, 2)) if pipe is not None and inherited[i]
    )
    try:
        timed_out, overflowed, broken_pipe, out, err = collect(
            child, input_bytes, timeout, max_buffer, kill_signal, unlimited
        )
    except BaseException:
        # never leave a child running behind a failed call
        try:
            child.kill()
        except ProcessLookupError:
            pass
        for pipe in (child.stdin, child.stdout, child.stderr):
            if pipe is not None and not pipe.closed:
                pipe.close()
        child.wait()
        raise
    code = "EPIPE" if broken_pipe else None
    if overflowed:
        code = "ENOBUFS"
    if timed_out:
        code = "ETIMEDOUT"
    if code:
        reply["error"] = {
            "message": "spawnSync %s %s" % (node_file, code),
            "code": code,
            "errno": -getattr(errno, code),
            "syscall": "spawnSync " + node_file,
            "path": node_file,
            "spawnargs": spawnargs,
        }
    if child.returncode < 0:
        reply["signal"] = signal.Signals(-child.returncode).name
    else:
        reply["status"] = child.returncode
    return reply, out, err


while True:
    size = read_exactly(4)
    if size is None:
        sys.exit(0)
    header = json.loads(read_exactly(struct.unpack("<I", size)[0]))
    input_bytes = None
    if header["inputLength"] >= 0:
        input_bytes = read_exactly(header["inputLength"]) or b""
    try:
        reply, out, err = run(header, input_bytes)
    except Exception as e:  # noqa: BLE001
        if header.get("started"):
            # the child ran: the call fails, as a spawnSync whose reading failed
            error = {"message": "spawnSync %s EIO (%r)" % (header["file"], e), "code": "EIO", "errno": -5}
            reply, out, err = {"pid": 0, "status": None, "signal": None, "error": error, "output": False}, None, None
        else:
            # nothing was started (Node would have refused the arguments): the worker runs it
            reply, out, err = {"refused": repr(e), "output": False}, None, None
    reply["stdoutLength"] = len(out) if out is not None else -1
    reply["stderrLength"] = len(err) if err is not None else -1
    data = json.dumps(reply).encode("utf8")
    write_all(struct.pack("<I", len(data)) + data)
    if out is not None:
        write_all(out)
    if err is not None:
        write_all(err)
