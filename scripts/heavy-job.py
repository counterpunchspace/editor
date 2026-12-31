#!/usr/bin/env python3
"""heavy-job.py rust|test <command…>: one heavy job at a time on this machine.

First come, first served, at low priority, with 2 Jest workers and 2 cargo jobs.

A waiting Rust job may go ahead of the queue when it uses the target folder of
the Rust job that just ran, at most twice in a row, so builds are reused.
Tickets of dead processes are ignored, never deleted, also when a later
process has the same pid.
"""
import os, re, signal, subprocess, sys, time

D = os.environ.get("HEAVY_JOB_DIR") or os.path.expanduser("~/.cache/counterpunch-heavy-jobs")
Q, LAST = os.path.join(D, ".queue"), os.path.join(D, ".last")
LOCKS = [os.path.join(D, ".lane-test"), os.path.join(D, ".lane-rust")]
ME = str(os.getpid())


def alive(pid):
    try:
        os.kill(int(pid), 0)
        return True
    except (ProcessLookupError, ValueError):
        return False
    except PermissionError:
        return True


def holds(pid, path):
    """Whether the process that wrote path still runs, not a later one that got its pid."""
    if not alive(pid):
        return False
    r = subprocess.run(["ps", "-o", "lstart=", "-p", pid], capture_output=True, text=True,
                       env=dict(os.environ, LC_ALL="C"))
    try:
        started = time.mktime(time.strptime(r.stdout.strip()))
        return started <= os.lstat(path).st_mtime + 2
    except (ValueError, OSError):
        return alive(pid)


def read(path):
    try:
        with open(path) as f:
            return f.read()
    except OSError:
        return ""


def owner(lock):
    try:
        return os.readlink(lock)
    except OSError:
        return None


def release(lock, pid):
    if owner(lock) == pid:
        try:
            os.unlink(lock)
        except OSError:
            pass


def tickets():
    names = [n for n in os.listdir(Q) if re.fullmatch(r"\d+-\d+", n)]
    return sorted(n for n in names if holds(n.split("-")[1], os.path.join(Q, n)))


def my_turn(ticket):
    waiting = tickets()
    if not waiting:
        return True
    key, _, jumps = read(LAST).partition("\n")
    if key and int(jumps or 0) < 2:
        same = [t for t in waiting if read(os.path.join(Q, t)) == key]
        if same:
            return same[0] == ticket
    return waiting[0] == ticket


def rust_key(args):
    text = " ".join(args)
    m = re.search(r"CARGO_TARGET_DIR=(\S+)|--target-dir[ =](\S+)", text)
    target = (m and (m[1] or m[2])) or os.environ.get("CARGO_TARGET_DIR")
    if target:
        return "rust " + os.path.abspath(target)
    r = subprocess.run(["git", "rev-parse", "--show-toplevel"], capture_output=True, text=True)
    return "rust " + (r.stdout.strip() or os.getcwd())


def main():
    lane, args = (sys.argv + [""])[1], sys.argv[2:]
    if lane not in ("rust", "test") or not args:
        sys.exit("usage: heavy-job.py rust|test <command…>")
    is_rust = lane == "rust" or re.search(r"\b(cargo|maturin)\b", " ".join(args))
    key = rust_key(args) if is_rust else ""
    os.makedirs(Q, exist_ok=True)
    ticket = f"{time.time_ns()}-{ME}"
    path = os.path.join(Q, ticket)
    with open(path + ".tmp", "w") as f:
        f.write(key)
    os.rename(path + ".tmp", path)
    child = None

    def stop(sig, _):
        if child and child.poll() is None:
            child.send_signal(sig)
        else:
            sys.exit(128 + sig)

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    try:
        said = False
        while True:
            if my_turn(ticket):
                got = []
                for lock in LOCKS:
                    who = owner(lock)
                    if who and not holds(who, lock):
                        release(lock, who)
                    try:
                        os.symlink(ME, lock)
                        got.append(lock)
                    except FileExistsError:
                        break
                if len(got) == len(LOCKS):
                    break
                for lock in got:
                    release(lock, ME)
            if not said:
                ahead = sum(t < ticket for t in tickets())
                print(f"[heavy] waiting, {ahead} job(s) ahead in the queue", file=sys.stderr, flush=True)
                said = True
            time.sleep(1.5)
        jumped = any(t < ticket for t in tickets())
        jumps = int(read(LAST).partition("\n")[2] or 0) + 1 if jumped else 0
        with open(LAST, "w") as f:
            f.write(f"{key}\n{jumps}")
        os.rename(path, path + ".started")
        args = [re.sub(r"--maxWorkers=\d+%?", "--maxWorkers=2", a) for a in args]
        child = subprocess.Popen(["nice", "-n", "15", *args], env=dict(os.environ, CARGO_BUILD_JOBS="2"))
        code = child.wait()
        return code if code >= 0 else 128 - code
    finally:
        for lock in LOCKS:
            release(lock, ME)


sys.exit(main())
