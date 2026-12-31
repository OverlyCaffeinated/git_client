{
  description = "Overly Caffeinated Git — Nix package, app and development shell";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-unstable";
    flake-utils.url = "github:numtide/flake-utils";
  };

  outputs = { self, nixpkgs, flake-utils }:
    let
      lib = nixpkgs.lib;

      # Full Tauri/WebKitGTK desktop builds are Linux-only. git-rpc and the
      # development shell are available on all default systems (incl. darwin).
      desktopSystems = [ "x86_64-linux" "aarch64-linux" ];

      version = (lib.importJSON ./src-tauri/tauri.conf.json).version;

      # Mirrors the Linux system dependencies in .github/workflows/ci.yml
      # (libwebkit2gtk-4.1-dev, libayatana-appindicator3-dev, librsvg2-dev,
      # libssl-dev; no xdo crate in Cargo.lock) plus the GIO/GLib runtime
      # pieces needed by WebKitGTK and wrapGAppsHook3.
      linuxLibs = pkgs: with pkgs; [
        webkitgtk_4_1
        gtk3
        glib
        glib-networking
        gsettings-desktop-schemas
        libsoup_3
        cairo
        pango
        gdk-pixbuf
        librsvg
        openssl
        libayatana-appindicator
        shared-mime-info
      ];

      cargoCommon = {
        src = self;
        cargoLock.lockFile = ./Cargo.lock;
        # The hermetic test suite is run by CI and scripts/verify.sh; skipping
        # it here avoids compiling every workspace member for each derivation.
        doCheck = false;
      };

      # The React/Vite frontend, with dependency hashes derived straight from
      # ui/package-lock.json (no manual npmDepsHash to keep in sync).
      ui = pkgs: pkgs.buildNpmPackage {
        pname = "overly-caffeinated-git-ui";
        inherit version;

        src = ./ui;
        nodejs = pkgs.nodejs_22;
        npmDeps = pkgs.importNpmLock { npmRoot = ./ui; };
        npmConfigHook = pkgs.importNpmLock.npmConfigHook;
        dontNpmInstall = true;

        installPhase = ''
          runHook preInstall
          mkdir -p "$out"
          cp -r dist/. "$out/"
          runHook postInstall
        '';

        meta = {
          description = "Static React/Vite frontend for Overly Caffeinated Git";
          platforms = lib.platforms.all;
        };
      };

      # Standalone stdio JSON-RPC backend for headless / VS Code setups.
      gitRpc = pkgs: pkgs.rustPlatform.buildRustPackage (cargoCommon // {
        pname = "git-rpc";
        inherit version;

        cargoBuildFlags = [ "--package" "git-rpc" ];

        nativeBuildInputs = with pkgs; [ makeWrapper ];

        postFixup = ''
          # git-core shells out to `git`. Append Nix's git as a fallback so a
          # user's own git (and its credential helpers / wrappers) still wins.
          wrapProgram "$out/bin/git-rpc" \
            --suffix PATH : "${lib.makeBinPath [ pkgs.git ]}"
        '';

        meta = {
          description = "stdio JSON-RPC Git backend for the VS Code extension";
          mainProgram = "git-rpc";
          platforms = lib.platforms.all;
        };
      });

      desktopItem = pkgs: pkgs.makeDesktopItem {
        name = "com.overlycaffeinated.git";
        exec = "git-app";
        desktopName = "Git Client";
        comment = "Desktop Git client for local repositories";
        categories = [ "Development" "RevisionControl" "GUI" ];
        icon = "com.overlycaffeinated.git";
        terminal = false;
      };

      # Tauri v2 desktop shell. The frontend is built separately and copied to
      # the `frontendDist` (`../ui/dist`) expected by src-tauri/tauri.conf.json
      # before Cargo compiles the crate, so no network-dependent
      # `beforeBuildCommand` is ever invoked.
      gitApp = pkgs: pkgs.rustPlatform.buildRustPackage (cargoCommon // {
        pname = "overly-caffeinated-git";
        inherit version;

        postPatch = ''
          mkdir -p ui/dist
          cp -r --no-preserve=mode ${ui pkgs}/. ui/dist/
        '';

        nativeBuildInputs = with pkgs; [
          pkg-config
          wrapGAppsHook3
          git
        ];
        buildInputs = linuxLibs pkgs;

        cargoBuildFlags = [ "--package" "git-app" ];

        postInstall = ''
          mkdir -p "$out/share/applications"
          cp "${desktopItem pkgs}/share/applications/"* "$out/share/applications/"

          install -Dm644 src-tauri/icons/32x32.png \
            "$out/share/icons/hicolor/32x32/apps/com.overlycaffeinated.git.png"
          install -Dm644 src-tauri/icons/128x128.png \
            "$out/share/icons/hicolor/128x128/apps/com.overlycaffeinated.git.png"
          install -Dm644 src-tauri/icons/128x128@2x.png \
            "$out/share/icons/hicolor/256x256/apps/com.overlycaffeinated.git.png"
        '';

        preFixup = ''
          # git-core shells out to `git`. Append Nix's git as a fallback so a
          # user's own git (and its credential helpers / wrappers) still wins.
          gappsWrapperArgs+=( --suffix PATH : "${lib.makeBinPath [ pkgs.git ]}" );
        '';

        meta = {
          description = "Overly Caffeinated Git — cross-platform desktop Git client";
          mainProgram = "git-app";
          platforms = desktopSystems;
        };
      });

      devShell = pkgs: pkgs.mkShell ({
        name = "overly-caffeinated-git-dev";

        packages = with pkgs; [
          rustc
          cargo
          rustfmt
          clippy
          nodejs_22
          git
          pkg-config
          openssl
        ] ++ lib.optionals pkgs.stdenv.isLinux (linuxLibs pkgs)
          ++ lib.optionals pkgs.stdenv.isDarwin (with pkgs; [
            clang
          ]);

        # WebKitGTK / GLib dynamically load libraries and GIO modules at runtime.
      } // lib.optionalAttrs pkgs.stdenv.isLinux {
        LD_LIBRARY_PATH = lib.makeLibraryPath (linuxLibs pkgs);
        GIO_MODULE_DIR = "${pkgs.glib-networking}/lib/gio/modules";
      });

    in
    flake-utils.lib.eachDefaultSystem (system:
      let
        pkgs = import nixpkgs { inherit system; };
        isDesktop = builtins.elem system desktopSystems;
      in
      {
        packages = {
          git-rpc = gitRpc pkgs;
        } // lib.optionalAttrs isDesktop {
          default = gitApp pkgs;
          overly-caffeinated-git = gitApp pkgs;
          git-client = gitApp pkgs;
        };

        apps = lib.optionalAttrs isDesktop {
          default = {
            type = "app";
            program = "${self.packages.${system}.default}/bin/git-app";
          };
        };

        devShells.default = devShell pkgs;
      }
    ) // {
      overlays.default = final: _prev:
        let
          pkgs = self.packages.${final.system} or { };
        in
        lib.optionalAttrs (pkgs ? git-rpc) {
          git-rpc = pkgs.git-rpc;
        } // lib.optionalAttrs (pkgs ? default) {
          overly-caffeinated-git = pkgs.default;
          git-client = pkgs.default;
        };
    };
}
