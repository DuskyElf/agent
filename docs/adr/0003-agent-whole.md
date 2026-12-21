# The agent nix package is the whole

`nix/package.nix` is the one definition, and its `agent` output is a
`pi` wrapper whose `PATH` carries every runtime tool the Pi-process
extensions spawn: openssh, git, bash, systemd, coreutils, util-linux,
and Orca. A consumer installs the whole thing with one `home.packages`
entry, or with `services.custom-tooling.agent.enable` in the
home-manager module, which works whether or not the service is enabled.
Installing the agent used to mean remembering `pi` and bubblewrap as
separate `home.packages` lines, and a package that needs the host
profile to happen to carry its tools is not a whole (169e247). Orca is
the `orcaCli` callPackage input, supplied by default from the numtide
llm-agents pin in `.tack/pins.toml` and the flake `llm-agents` input,
because the entries once left it null and the package silently omitted
it (b15b25e).

The wrapper sets no jail-tools variables, and the agent config tree
stays the live checkout Pi defaults to. The wrapper does not set
`PI_CODING_AGENT_DIR`.

## Considered Options

- Separate `home.packages` lines for `pi` and its tools: rejected. It
  is the remembered-list failure the whole exists to end.
- `pkgs.orca` filling the Orca slot: never. That package is the GNOME
  screen reader, so the input is named `orcaCli` to dodge it.
