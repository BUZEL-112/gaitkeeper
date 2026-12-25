"""Creates the Modal secrets that need no typing: the database address and two logins with new random passwords.

  python deploy/make_secrets.py POOLER-HOST PROJECT-REF

The passwords are made here, sent to Modal and never printed. Your own database password is not needed: it stays in
the secret `agentdet-owner` that you made by hand. Stops without changing anything if one of the secrets already exists.
"""

import re
import secrets
import sys

import modal

NAMES = ["agentdet-address", "agentdet-logins", "agentdet-api", "agentdet-admin"]


def plan(host: str, ref: str) -> dict[str, dict[str, str]]:
    if not re.fullmatch(r"[a-z0-9.-]+\.pooler\.supabase\.com", host) or not re.fullmatch(r"[a-z0-9]{20}", ref):
        raise SystemExit("Expected something like: aws-0-eu-west-1.pooler.supabase.com abcdefghijklmnopqrst")
    ingest, admin = secrets.token_hex(24), secrets.token_hex(24)
    url = lambda user, password: f"postgres://{user}.{ref}:{password}@{host}:5432/postgres"
    return {
        "agentdet-address": {"DB_USER": f"postgres.{ref}", "DB_HOST": host},
        "agentdet-logins": {"INGEST_PASSWORD": ingest, "ADMIN_PASSWORD": admin},
        "agentdet-api": {"DATABASE_URL": url("api_login", ingest)},
        "agentdet-admin": {"DATABASE_URL": url("admin_login", admin)},
    }


def main(argv: list[str]) -> None:
    if len(argv) != 2:
        raise SystemExit(__doc__)
    wanted = plan(*argv)
    taken = {s.name for s in modal.Secret.objects.list()} & set(NAMES)
    if taken:
        raise SystemExit(f"Already there, nothing changed: {', '.join(sorted(taken))}")
    for name in NAMES:
        modal.Secret.objects.create(name, wanted[name])
        print(f"Created {name}")


if __name__ == "__main__":
    main(sys.argv[1:])
