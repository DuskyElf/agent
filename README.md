# Pi agent

A small always-on agent that runs on my homelab. I rant to it on Discord, and it breaks that down into tasks and queues them on one of my machines.

It has been really helpful for getting things done. I tend to have lots of ideas but no clear order for them. It keeps 3 to 5 agents running on each machine, unblocks them, and brings work to my inbox when it needs my attention.

It is a DIY setup built from Discord bots, a few Python scripts, and T3Code's MCP. Practical and easy to tweak, rather than a polished platform.

## Setup

Enable `services.custom-tooling` with role `host` from `nix/hm-module.nix` in home-manager. Activation links the service wrapper at `~/.local/state/nix/gcroots/custom-tooling-service` as a gcroot, and the home-manager unit runs that wrapper. Use bots create NAME to add a bot. Each bot lives in Discord and talks to its own snoozed T3Code thread.

Secrets stay in ~/.pi/user/<tool>/keys.env and are never stored in the repo.

## Notes

This repo describes one personal setup, not a template. Machine names, models, and bot identities are specific to this homelab. State and personal files stay in gitignored directories.

Bot avatars use a partial vendored copy of [sig-0/boring-avatars-go](https://github.com/sig-0/boring-avatars-go) under Apache-2.0. The upstream commit, license, and local changes are recorded in tooling/avatar/avatars/NOTICE.md.
