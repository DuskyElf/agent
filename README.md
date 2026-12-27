> [!WARNING]
> **Archived.** This was a cool experiment, but I have moved on. I now use
> OpenBot with OpenCode. This repo is kept for reference and will not be
> maintained.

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

**Your workers live in a jail they can't just walk out of.** Straight up,
workers run in Orca worktrees locked into a jail built from [named permissions](docs/adr/0001-named-jail-permissions-in-config.md).
They only see the paths their profile actually binds, and no host fact
means no bind, period. Their [git metadata stays protected](docs/adr/0008-protected-git-metadata-with-workspace-rw.md)
while they work, and ssh signing goes through a [host logging proxy](docs/adr/0007-ssh-agent-sign-logging-fails-closed.md)
that fails closed instead of silently letting stuff through.

**The browser situation is handled.** When bots need real tabs and real
logins, they drive the Ardia browser through a pinned CLI behind the
[orca-browser wrapper](skills/orca-browser/SKILL.md). Jailed workers get
their own [shared clean-profile instance](docs/adr/0006-shared-clean-profile-ardia-for-jailed-workers.md),
so browser checks just run by name from inside the jail and nobody's
personal profile gets touched.

**It all ships as one fat nix package.** Everything installs as the
[agent whole](docs/adr/0003-agent-whole.md), which is the term the [glossary](GLOSSARY.md)
uses for it. This repo sits in dotfiles as a submodule linked live into
place, so you edit here and the next fresh session just has it. No rebuild,
no ceremony.

## Setup

This repo lives in my dotfiles as the `apps/pi/agent` submodule. A home
switch links it live at `~/.pi/agent`, so an edit here needs no rebuild to
take effect in a fresh session. Workers run from Orca worktrees of this
repo and of the dotfiles repo, under a jail that binds only the paths their
profile names.
