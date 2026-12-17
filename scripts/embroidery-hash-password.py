#!/usr/bin/env python3
"""Print a value for the EMBROIDERY_PASSWORD_HASH env var.

    python3 scripts/embroidery-hash-password.py           # scrypt (default)
    python3 scripts/embroidery-hash-password.py --pbkdf2  # PBKDF2-SHA256

The password is typed at a hidden prompt, twice. It is never echoed, written
to disk, or passed on the command line (where shell history would keep it).
Paste the printed line into Vercel > Project > Settings > Environment
Variables as EMBROIDERY_PASSWORD_HASH. Setting a new hash logs everyone out.

Checks are forgiving: case is ignored and runs of spaces count as one, so
"Jane Doe", "jane  doe " and "JANE DOE" are the same password.
"""

import argparse
import getpass
import os
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "api", "embroidery"))

from _embroidery_api import auth  # noqa: E402

MIN_LENGTH = 8


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--pbkdf2", action="store_true", help="use PBKDF2-SHA256 instead of scrypt")
    args = parser.parse_args()

    pw = getpass.getpass("Password: ")
    # Checked after normalization (spaces collapsed, case ignored), which is
    # what the server compares.
    if len(auth.normalize_password(pw)) < MIN_LENGTH:
        print(f"Use at least {MIN_LENGTH} characters, not counting extra spaces (a short phrase is easiest to type on a phone).", file=sys.stderr)
        return 1
    if auth.normalize_password(getpass.getpass("Again: ")) != auth.normalize_password(pw):
        print("The two entries don't match.", file=sys.stderr)
        return 1

    encoded = auth.hash_password_pbkdf2(pw) if args.pbkdf2 else auth.hash_password(pw)
    assert auth.verify_password(pw, encoded)
    print(encoded)
    return 0


if __name__ == "__main__":
    sys.exit(main())
