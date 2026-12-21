#!/usr/bin/env python3
"""Manage login accounts from the command line (used by setup.sh).

Usage:
  python manage_users.py list
  python manage_users.py add <username> <password> [--role admin|viewer]
  python manage_users.py remove <username>
"""

import argparse
import sys
from pathlib import Path

# Allow running from any directory: the backend folder holds the services package.
sys.path.insert(0, str(Path(__file__).resolve().parent))

from services import user_service  # noqa: E402


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="Manage dashboard login accounts.")
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("list", help="list accounts")
    add_p = sub.add_parser("add", help="create an account")
    add_p.add_argument("username")
    add_p.add_argument("password")
    add_p.add_argument("--role", choices=user_service.ROLES, default="viewer")
    remove_p = sub.add_parser("remove", help="remove an account")
    remove_p.add_argument("username")
    args = parser.parse_args(argv)

    if args.command == "list":
        users = [{"username": user_service.BUILTIN_USER, "role": "admin", "builtin": True}]
        users.extend(user_service.list_users())
        for user in users:
            tag = " (built-in)" if user["builtin"] else ""
            print(f"{user['username']}\t{user['role']}{tag}")
        return 0

    username = args.username.strip().lower()

    if args.command == "add":
        try:
            user = user_service.create_user(username, args.password, args.role)
        except user_service.UserExistsError:
            print(f"User '{username}' already exists. Remove it first to set a new password.", file=sys.stderr)
            return 1
        except ValueError as exc:
            print(str(exc), file=sys.stderr)
            return 1
        print(f"User '{user['username']}' created ({user['role']})")
        return 0

    if username == user_service.BUILTIN_USER:
        print("The built-in super-user account cannot be removed.", file=sys.stderr)
        return 1
    if not user_service.delete_user(username):
        print(f"User '{username}' not found.", file=sys.stderr)
        return 1
    print(f"User '{username}' removed")
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except user_service.UserStoreError as exc:
        print(str(exc), file=sys.stderr)
        raise SystemExit(1)
