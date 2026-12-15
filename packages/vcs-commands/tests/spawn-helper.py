# The spawn helper of spawn-helper-setup.ts, in Python: the same protocol and the same results as
# spawn-helper.mjs (Node's spawnSync), but Python's subprocess spawns with vfork, so each child
# costs about 2 ms instead of 3 (statewalker/webrun-vcs#880). The setup prefers it when python3
# runs; spawn-helper.test.ts compares its results with Node's own spawnSync.
#
# What it reproduces of spawnSync: the program looked up on the PATH of the environment given,
# cwd, env, input, stdio "pipe"/"ignore", `shell` (`/bin/sh -c <command and arguments>`, or the
# shell named), `timeout` and `killSignal` (the child killed, error ETIMEDOUT), `maxBuffer`
# (the error ENOBUFS; Node also kills the child once it has read past the limit, which races with
# the child's exit, while here the child always runs to its end and its output is kept), spawn
# errors (ENOENT, EACCES, ...) with Node's fields, and a status or a signal name.
import errno
import json
import os
import signal
import struct
import subprocess
import sys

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
    timed_out = False
    try:
        out, err = child.communicate(input_bytes, timeout=timeout)
    except subprocess.TimeoutExpired:
        timed_out = True
        child.send_signal(kill_signal)
        out, err = child.communicate()
    code = None
    if max_buffer is not None and max_buffer != float("inf"):
        for name, data in (("stdout", out), ("stderr", err)):
            if data is not None and len(data) > max_buffer:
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
