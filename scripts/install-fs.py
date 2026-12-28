#!/usr/bin/env python3
"""Creation helpers for install.sh private staging objects.

The caller receives the pathname and the identity taken from the descriptor
used to create/open the object. The identity is never recaptured by statting
the pathname afterwards.
"""

import os
import secrets
import stat
import sys


def fail(message):
    sys.stderr.write("error: %s\n" % message)
    return 1


def create(kind, parent, prefix):
    if kind not in ("dir", "file"):
        return fail("unknown staging kind: %s" % kind)
    try:
        parent_fd = os.open(parent, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0))
    except OSError as exc:
        return fail("cannot open staging parent %s: %s" % (parent, exc))
    try:
        dir_flags = (
            os.O_RDONLY
            | getattr(os, "O_DIRECTORY", 0)
            | getattr(os, "O_NOFOLLOW", 0)
        )
        file_flags = (
            os.O_WRONLY
            | os.O_CREAT
            | os.O_EXCL
            | getattr(os, "O_NOFOLLOW", 0)
        )
        for _ in range(128):
            name = prefix + secrets.token_hex(8)
            try:
                if kind == "dir":
                    os.mkdir(name, 0o700, dir_fd=parent_fd)
                    fd = os.open(name, dir_flags, dir_fd=parent_fd)
                else:
                    fd = os.open(name, file_flags, 0o600, dir_fd=parent_fd)
            except FileExistsError:
                continue
            except OSError as exc:
                return fail("cannot create staging %s: %s" % (name, exc))
            try:
                st = os.fstat(fd)
                # Confirm the newly created name still denotes the object whose
                # descriptor we hold before publishing its identity.
                current = os.stat(name, dir_fd=parent_fd, follow_symlinks=False)
                if (st.st_dev, st.st_ino) != (current.st_dev, current.st_ino):
                    return fail("staging path changed during creation")
                if st.st_uid != os.geteuid():
                    return fail("staging owner changed during creation")
                if kind == "dir" and not stat.S_ISDIR(st.st_mode):
                    return fail("staging creation did not produce a directory")
                if kind == "file" and not stat.S_ISREG(st.st_mode):
                    return fail("staging creation did not produce a regular file")
                path = parent + ("" if parent.endswith("/") else "/") + name
                sys.stdout.write("%s\t%d:%d\n" % (path, st.st_dev, st.st_ino))
                return 0
            finally:
                os.close(fd)
        return fail("could not allocate a unique staging name")
    finally:
        os.close(parent_fd)


def main():
    if len(sys.argv) != 5 or sys.argv[1] != "create":
        sys.stderr.write(
            "usage: install-fs.py create <dir|file> <parent> <prefix>\n"
        )
        return 2
    return create(sys.argv[2], sys.argv[3], sys.argv[4])


if __name__ == "__main__":
    sys.exit(main())
