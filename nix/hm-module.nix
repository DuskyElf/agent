# Home-manager module for custom-tooling. The interface is enable,
# agentDir and environment, plus the agent whole options below.
#
# enable runs the one service on this machine. There is no client role and
# no ssh tunnel: the client and the service share a local socket.
#
# The packages come from nix/package.nix called with this consumer's pkgs,
# so a consumer with stable pkgs builds the package with nodejs_24 pinned
# inside, keeping the runtime fixed. Set
# services.custom-tooling.agent.enable to install the `agent` whole (the
# pi wrapper with every declared runtime tool) as the one home.packages
# entry, independently of whether the service is enabled. With an
# orcaPackage, agent.enable also installs the Orca launcher into
# home.file, with Exec at the wrapper binary, so a launcher search
# (fuzzel and friends) finds Orca even though no Orca package sits in
# home.packages. Pass piPackage
# when this consumer's pkgs carries a Pi below the 0.81 floor, and
# orcaPackage with the consumer's Orca IDE command package. The flake and
# tack entries supply Orca from the numtide llm-agents pin by default;
# this module has no pin of its own, so orcaPackage is the override a
# home-manager consumer uses. The module does not define either Pi or
# Orca; it forwards them into nix/package.nix. The Ardia app rides the
# same shape through ardiaPackage: this module has no pin of its own,
# and a consumer passes the official ardia flake's ardia package (or
# leaves it null and the agent whole carries no app).
{
  config,
  lib,
  pkgs,
  ...
}:
let
  cfg = config.services.custom-tooling;

  packageSet = pkgs.callPackage ./package.nix (
    lib.optionalAttrs (cfg.orcaPackage != null) {
      orcaCli = cfg.orcaPackage;
    }
    // lib.optionalAttrs (cfg.piPackage != null) {
      pi-coding-agent = cfg.piPackage;
    }
    // lib.optionalAttrs (cfg.ardiaPackage != null) {
      ardiaAppPackage = cfg.ardiaPackage;
    }
  );
  servicePkg = packageSet.custom-tooling-service;

  envList = attrs: lib.mapAttrsToList (name: value: "${name}=${value}") attrs;

  # The socket dir the client and the service dial. CUSTOM_TOOLING_STATE_DIR
  # in environment names it when set. Otherwise it follows agentDir, and the
  # service unit exports it, so a non-default agentDir still lands both on
  # the same socket.
  stateDir = cfg.environment.CUSTOM_TOOLING_STATE_DIR or "${cfg.agentDir}/.tmp/custom-tooling";

  hostEnv = {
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
      description = "Path to the agent checkout. The default socket dir is agentDir/.tmp/custom-tooling.";
    };

    piPackage = lib.mkOption {
      type = lib.types.nullOr lib.types.package;
      default = null;
      description = ''
        The pi-coding-agent package for the agent whole, version 0.81 or
        newer. Null uses this consumer's pkgs pi-coding-agent when present.
      '';
    };

    orcaPackage = lib.mkOption {
      type = lib.types.nullOr lib.types.package;
      default = null;
      description = ''
        The Orca IDE command package for the agent whole. The flake and
        tack entries supply Orca from the numtide llm-agents pin by
        default; a home-manager consumer passes its Orca package here.
        Null leaves the wrapper PATH without Orca, and worker_report then
        resolves orca-ide or orca from the inherited PATH. This is not
        pkgs.orca, which is the GNOME screen reader.
      '';
    };

    ardiaPackage = lib.mkOption {
      type = lib.types.nullOr lib.types.package;
      default = null;
      description = ''
        The Ardia app package for the agent whole and the ardia-app
        output: the official ardia-browser/ardia flake's ardia
        package. The flake and tack entries supply it from their pin
        by default; this module has no pin of its own, so a
        home-manager consumer passes it here. Null leaves the app out
        of the wrapper PATH, and the ardia-app output refuses to
        evaluate.
      '';
    };

    agent.enable = lib.mkEnableOption "install the agent whole (the pi wrapper with every declared runtime tool) into home.packages";

    environment = lib.mkOption {
      type = lib.types.attrsOf lib.types.str;
      default = { };
      description = ''
        Environment for the service unit. CUSTOM_TOOLING_STATE_DIR names
        the socket dir.
      '';
    };
  };

  config = lib.mkMerge [
    (lib.mkIf cfg.agent.enable {
      home.packages = [ packageSet.agent ];
    })

    (lib.mkIf (cfg.agent.enable && cfg.orcaPackage != null) {
      home.file.".local/share/applications/orca-ide.desktop".text = ''
        [Desktop Entry]
        Categories=Development
        Comment=Next-gen IDE for parallel agentic development
        Exec=${lib.getExe cfg.orcaPackage} %U
        GenericName=Agentic Development Environment
        Icon=${cfg.orcaPackage}/share/icons/hicolor/512x512/apps/orca-ide.png
        MimeType=text/markdown;text/csv;text/tab-separated-values;x-scheme-handler/orca
        Name=Orca
        StartupWMClass=orca
        Type=Application
        Version=1.5
      '';
    })

    (lib.mkIf cfg.enable {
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
    })
  ];
}
