{
  description = "TCGplayer cart optimizer (WXT/React/Effect + Rust WASM solver)";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-unstable";
    rust-overlay = {
      url = "github:oxalica/rust-overlay";
      inputs.nixpkgs.follows = "nixpkgs";
    };
  };

  outputs =
    {
      nixpkgs,
      rust-overlay,
      ...
    }:
    let
      systems = [
        "x86_64-linux"
        "aarch64-linux"
        "x86_64-darwin"
        "aarch64-darwin"
      ];
      forAllSystems = nixpkgs.lib.genAttrs systems;
    in
    {
      devShells = forAllSystems (
        system:
        let
          pkgs = import nixpkgs {
            inherit system;
            overlays = [ rust-overlay.overlays.default ];
          };
          rustToolchain = pkgs.rust-bin.stable.latest.default.override {
            extensions = [
              "clippy"
              "rustfmt"
            ];
            targets = [ "wasm32-unknown-unknown" ];
          };
        in
        {
          default = pkgs.mkShellNoCC {
            packages =
              [
                pkgs.bun
                rustToolchain
              ]
              ++ pkgs.lib.optionals pkgs.stdenv.isLinux [
                pkgs.mold
                pkgs.llvmPackages.clang
              ];

            shellHook = ''
              echo "tcgplayer-cart-rust devShell: bun $(bun --version), $(rustc --version)"
            '';
          };
        }
      );
    };
}
