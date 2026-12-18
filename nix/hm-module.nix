# Home-manager module for custom-tooling. The interface is three options:
# enable, agentDir and environment.
#
# enable runs the one service on this machine. There is no client role and
# no ssh tunnel: the client and the service share a local socket.
#
# The packages come from nix/package.nix called with this consumer's pkgs,
# so a consumer with stable pkgs builds the package with nodejs_24 pinned
# inside, keeping the runtime fixed.
{
  config,
  lib,
  pkgs,
  ...
}:
let
  cfg = config.services.custom-tooling;

  packageSet = pkgs.callPackage ./package.nix { };
  servicePkg = packageSet.custom-tooling-service;

  envList = attrs: lib.mapAttrsToList (name: value: "${name}=${value}") attrs;

  # The socket dir the client and the service dial. CUSTOM_TOOLING_STATE_DIR
  # in environment names it when set. Otherwise it follows agentDir, and the
  # service unit exports it, so a non-default agentDir still lands both on
  # the same socket.
  stateDir =
    cfg.environment.CUSTOM_TOOLING_STATE_DIR or "${cfg.agentDir}/.tmp/custom-tooling";

  hostEnv =
    {
      CUSTOM_TOOLING_STATE_DIR = stateDir;
      PATH = "/run/current-system/sw/bin:/usr/bin:/bin";
    }
    // cfg.environment;
in
{
  options.services.custom-tooling = {
    enable = lib.mkEnableOption "the custom-tooling service";

    agentDir = lib.mkOption {
      type = lib.types.str;
      default = "${config.home.homeDirectory}/.pi/agent";
      description = "Path to the agent checkout. Notes live at agentDir/notes, and the default socket dir is agentDir/.tmp/custom-tooling.";
    };

    environment = lib.mkOption {
      type = lib.types.attrsOf lib.types.str;
      default = { };
      description = ''
        Environment for the service unit. CUSTOM_TOOLING_STATE_DIR names
        the socket dir.
      '';
    };
  };

  config = lib.mkIf cfg.enable {
    # Activation puts a gcroot symlink on the service package, so a
    # garbage collection cannot delete the store path the unit starts.
    home.activation.customToolingServiceGcroot = lib.hm.dag.entryAfter [ "writeBoundary" ] ''
      mkdir -p ${config.home.homeDirectory}/.local/state/nix/gcroots
      ln -sfn ${servicePkg} ${config.home.homeDirectory}/.local/state/nix/gcroots/custom-tooling-service
    '';

    systemd.user.services.custom-tooling = {
      Unit = {
        Description = "custom-tooling service (Pi tool socket)";
        After = [ "network-online.target" ];
        Wants = [ "network-online.target" ];
      };
      Service = {
        ExecStart = "${servicePkg}";
        Environment = envList hostEnv;
        WorkingDirectory = cfg.agentDir;
        Restart = "always";
        RestartSec = 10;
        Umask = "0077";
      };
      Install.WantedBy = [ "default.target" ];
    };
  };
}
