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

## A board, not a pile of chats

Each bot lives in a Home Chat and keeps its work on an items board. Waiting,
needs you, and closed work stay visible at a glance, as the screenshot
shows. Workers report back there, so nothing buries itself in a scroll.

## Jailed workers with named permissions

Workers run in Orca worktrees inside a jail built from named permissions.
A job sees only the paths its profile binds, and a grant with no host fact
emits no bind at all. Git metadata stays protected during work, and
ssh-agent signing requests route through a host logging proxy that fails
closed.

## A real browser under the bots

Web work that needs real tabs and logins drives the Ardia browser through a
pinned CLI. Jailed workers share a clean-profile Ardia instance, so browser
checks run by name from inside the jail without touching a personal
profile.

## Skills rewritten to fit

Poteto mode came from pstack and got rewritten for this Orca and Pi setup,
where a coordinator starts workers and bot-rules owns model and review
rules. The default Orca skills were replaced with compressed vendored
modules, pinned to exact upstream commits.

## One whole, live from dotfiles

Everything installs as one nix agent whole. This repo lives in dotfiles as
a submodule linked live into place, so an edit here takes effect in a
fresh session with no rebuild.

## Setup

This repo lives in my dotfiles as the `apps/pi/agent` submodule. A home
switch links it live at `~/.pi/agent`, so an edit here needs no rebuild to
take effect in a fresh session. Workers run from Orca worktrees of this
repo and of the dotfiles repo, under a jail that binds only the paths their
profile names.
