"""Runs one of the deployed maintenance functions and prints the answer on your own screen only.

  python deploy/ops.py migrate
  python deploy/ops.py logins
  python deploy/ops.py create-site https://WORKSPACE--agent-detection-shop.eu-west.modal.run
  python deploy/ops.py create-run --site pk_... --visitor human --participant P001 --task buy-backpack
  python deploy/ops.py report
  python deploy/ops.py purge
  python deploy/ops.py delete-session SESSION-ID
"""

import sys

import modal

COMMANDS = {  # command: (function, how it takes the rest of the line)
    "migrate": ("migrate", lambda rest: []),
    "logins": ("logins", lambda rest: []),
    "create-site": ("create_site", lambda rest: [rest[0]]),
    "create-run": ("create_run", lambda rest: [rest]),
    "report": ("report", lambda rest: []),
    "purge": ("purge", lambda rest: []),
    "delete-session": ("delete_session", lambda rest: [rest[0]]),
}


def main(argv: list[str]) -> int:
    if not argv or argv[0] not in COMMANDS or (argv[0] in ("create-site", "delete-session") and len(argv) != 2):
        print(__doc__)
        return 2
    name, arguments = COMMANDS[argv[0]]
    result = modal.Function.from_name("agent-detection-api", name).remote(*arguments(argv[1:]))
    print(result["output"])
    return 0 if result["ok"] else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
