"""The base image both apps use: Debian with one exact Node version, checked against its published checksum."""

import modal

NODE = "node-v24.24.0-linux-x64"
SHA256 = "dde10a3a9dc4b3a942ecd0aef322dd9ed3ad869eebe7988cfba8101efd6ea937"  # nodejs.org/dist/v24.24.0/SHASUMS256.txt

node_image = (
    modal.Image.debian_slim(python_version="3.13")
    .apt_install("ca-certificates", "curl", "git")
    .run_commands(
        f"curl -fsSLo /tmp/node.tgz https://nodejs.org/dist/v24.24.0/{NODE}.tar.gz",
        f"echo '{SHA256}  /tmp/node.tgz' | sha256sum -c -",
        "tar -xzf /tmp/node.tgz -C /usr/local --strip-components=1 && rm /tmp/node.tgz",
    )
)
