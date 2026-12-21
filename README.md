# Pi Config

It is a DIY setup built from Orca bots, a Pi extension for jailed workers,
a small custom-tooling service for search and fetch, and the Ardia
browser that bots drive through a pinned CLI for web work needing real
tabs and logins. Everything installs as one nix agent whole. Practical and
easy to tweak, rather than a polished platform.

It has been really helpful for getting things done. I tend to have lots of
ideas but no clear order for them. It keeps worker agents running in Orca
worktrees, unblocks them, and brings work back to me when it needs my
attention.

![Orca Home Chat with the Superbot and Puck bots, waiting and closed items, and the dotfiles project](orca-home.png)

## Setup

This repo lives in my dotfiles as the `apps/pi/agent` submodule. A home
switch links it live at `~/.pi/agent`, so an edit here needs no rebuild to
take effect in a fresh session. Workers run from Orca worktrees of this
repo and of the dotfiles repo, under a jail that binds only the paths their
profile names.
