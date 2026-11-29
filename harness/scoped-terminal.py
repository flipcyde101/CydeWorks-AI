"""The disposable preview's three-command PTY program."""

import os
from pathlib import Path
import pty
import re
import select
import sys
import termios


def isolated():
    interfaces = {
        line.split(":", 1)[0].strip()
        for line in Path("/proc/net/dev").read_text().splitlines()[2:]
    }
    mounts = {row.split()[1]: row.split()[2] for row in Path("/proc/mounts").read_text().splitlines()}
    outside = ("/mnt/c", "/mnt/d", "/home", "/run/user", "/var/run/docker.sock")
    return (os.getuid() != 0 and os.getpid() <= 2 and interfaces == {"lo"}
            and os.getcwd() == "/work"
            and all(mounts.get(path) == "tmpfs" for path in ("/work", "/state", "/tmp"))
            and not any(Path(path).exists() for path in outside))


def receive(fd):
    if not select.select([fd], [], [], 1)[0]:
        raise RuntimeError("PTY did not respond.")
    return os.read(fd, 512)


def main():
    if sys.argv[1:] and (sys.argv[1:] != ["isolated"] or not isolated()):
        return 2
    master, slave = pty.openpty()
    try:
        if not os.isatty(master) or not os.isatty(slave):
            return 2
        attrs = termios.tcgetattr(slave)
        attrs[1] &= ~termios.OPOST
        attrs[3] &= ~termios.ECHO
        termios.tcsetattr(slave, termios.TCSANOW, attrs)
        print("ready", flush=True)
        while line := sys.stdin.buffer.readline(98):
            if not re.fullmatch(rb"[\x20-\x7e]{1,96}\n", line):
                return 2
            os.write(master, line)
            command = receive(slave)
            if command != line:
                return 2
            reply = {
                b"help\n": b"help",
                b"status\n": b"status",
                b"check\n": b"checked",
            }.get(command, b"unsupported")
            os.write(slave, reply + b"\n")
            result = receive(master)
            if result != reply + b"\n":
                return 2
            sys.stdout.buffer.write(result)
            sys.stdout.buffer.flush()
        return 0
    finally:
        os.close(slave)
        os.close(master)


if __name__ == "__main__":
    sys.exit(main())
