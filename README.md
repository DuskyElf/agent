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

**Workers stay in a jail they cannot widen.** Workers run in Orca
worktrees inside a jail built from [named permissions](docs/adr/0001-named-jail-permissions-in-config.md).
A job sees only the paths its profile binds, and a grant with no host fact
emits no bind at all. [Git metadata stays protected](docs/adr/0008-protected-git-metadata-with-workspace-rw.md)
during work, and ssh-agent signing requests route through a [host logging
proxy that fails closed](docs/adr/0007-ssh-agent-sign-logging-fails-closed.md).

**A real browser under the bots.** Web work that needs real tabs and
logins drives the Ardia browser through a pinned CLI, behind the
[orca-browser wrapper](skills/orca-browser/SKILL.md). Jailed workers share
the [clean-profile instance](docs/adr/0006-shared-clean-profile-ardia-for-jailed-workers.md),
so browser checks run by name from inside the jail without touching a
personal profile.

**One nix whole, live from dotfiles.** Everything installs as the
[agent whole](docs/adr/0003-agent-whole.md), the term the [glossary](GLOSSARY.md)
defines. This repo lives in dotfiles as a submodule linked live into place,
so an edit here takes effect in a fresh session with no rebuild.

## Setup

This repo lives in my dotfiles as the `apps/pi/agent` submodule. A home
switch links it live at `~/.pi/agent`, so an edit here needs no rebuild to
take effect in a fresh session. Workers run from Orca worktrees of this
repo and of the dotfiles repo, under a jail that binds only the paths their
profile names.
