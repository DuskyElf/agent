# Home-manager module for custom-tooling. The interface is five options:
# enable, role, agentDir, environment and remoteHost.
#
# role host runs the one service. role compute runs no service. It installs
# the client and an ssh tunnel unit that forwards the local socket to the
# homelab socket, so the client on this machine talks to the service on
# homelab with no code change.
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
  clientPkg = packageSet.custom-tooling;

  envList = attrs: lib.mapAttrsToList (name: value: "${name}=${value}") attrs;

  # The socket dir both sides dial. CUSTOM_TOOLING_STATE_DIR in environment
  # names it when set. Otherwise it follows agentDir, and the host unit and
  # the compute session both export it, so a non-default agentDir still
  # lands the client and the service on the same socket.
  stateDir =
    cfg.environment.CUSTOM_TOOLING_STATE_DIR or "${cfg.agentDir}/.tmp/custom-tooling";

  hostEnv =
    {
      ZK_NOTEBOOK_DIR = "${cfg.agentDir}/notes";
      CUSTOM_TOOLING_STATE_DIR = stateDir;
      THREADS_NOTIFY_STATE_DIR = "${cfg.agentDir}/.tmp/threads";
      PATH = "/run/current-system/sw/bin:/usr/bin:/bin";
    }
    // cfg.environment;
  localSocket = "${stateDir}/custom-tooling.sock";
  # The same path on homelab. agentDir is the same checkout path on both
  # machines, and a CUSTOM_TOOLING_STATE_DIR set here is set there too.
  remoteSocket = localSocket;
in
{
  options.services.custom-tooling = {
    enable = lib.mkEnableOption "the custom-tooling service (role host) or its client and ssh tunnel (role compute)";

    role = lib.mkOption {
      type = lib.types.enum [
        "host"
        "compute"
      ];
      description = ''
        host runs the custom-tooling service. compute runs no service. It
        installs the client and tunnels the socket to homelab over ssh.
      '';
    };

    agentDir = lib.mkOption {
      type = lib.types.str;
      default = "${config.home.homeDirectory}/.pi/agent";
      description = "Path to the agent checkout. Notes live at agentDir/notes, and the default socket dir is agentDir/.tmp/custom-tooling.";
    };

    environment = lib.mkOption {
      type = lib.types.attrsOf lib.types.str;
      default = { };
      description = ''
        Environment for the unit. On host these variables go to the service.
        On compute they go to the tunnel unit and the session, so the client
        finds the forwarded socket. CUSTOM_TOOLING_STATE_DIR names the
        socket dir on compute.
      '';
    };

    remoteHost = lib.mkOption {
      type = lib.types.str;
      default = "homelab";
      description = "SSH target for the compute tunnel unit. The default keeps the homelab alias.";
    };
  };

  config = lib.mkMerge [
    (lib.mkIf cfg.enable (lib.mkIf (cfg.role == "host") {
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
    }))

    (lib.mkIf cfg.enable (lib.mkIf (cfg.role == "compute") {
      home.packages = [ clientPkg ];
      home.sessionVariables = { CUSTOM_TOOLING_STATE_DIR = stateDir; } // cfg.environment;

      systemd.user.services.custom-tooling-tunnel = {
        Unit = {
          Description = "custom-tooling ssh tunnel to homelab";
          After = [ "network-online.target" ];
          Wants = [ "network-online.target" ];
        };
        Service = {
          ExecStartPre = [
            "${pkgs.coreutils}/bin/mkdir -p ${stateDir}"
            "${pkgs.coreutils}/bin/rm -f ${localSocket}"
          ];
          ExecStart = "${pkgs.openssh}/bin/ssh -N -o ExitOnForwardFailure=yes -L ${localSocket}:${remoteSocket} ${cfg.remoteHost}";
          Environment = envList cfg.environment;
          Restart = "always";
          RestartSec = 5;
        };
        Install.WantedBy = [ "default.target" ];
      };
    }))
  ];
}
