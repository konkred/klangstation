#!/bin/bash
# Baut librespot 0.8.0 fuer den Pi (arm64) mit Lautstaerke-Socket: Klangstation meldet darueber die Lautstaerke des
# Netzwerk-Lautsprechers, der Regler in Spotify zieht mit. Auf einem x86-Rechner in diesem Ordner starten:
#   podman run --rm -v "$PWD":/work:Z docker.io/library/debian:trixie bash /work/build.sh
# Danach librespot-arm64 auf dem Pi als /opt/klangstation/bin/librespot ablegen (geht dem Paket vor) und Klangstation
# neu starten. Zurueck: Datei loeschen, neu starten.
set -euo pipefail
dpkg --add-architecture arm64; apt-get update -qq
apt-get install -y -qq --no-install-recommends ca-certificates curl git gcc libc6-dev gcc-aarch64-linux-gnu libc6-dev-arm64-cross pkg-config libssl-dev:arm64 libasound2-dev:arm64 >/dev/null
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y -q --profile minimal --target aarch64-unknown-linux-gnu
. "$HOME/.cargo/env"
git clone -q --depth 1 --branch v0.8.0 https://github.com/librespot-org/librespot /src; cd /src
git apply /work/volume-socket.patch
export PKG_CONFIG_ALLOW_CROSS=1 PKG_CONFIG_PATH=/usr/lib/aarch64-linux-gnu/pkgconfig CARGO_TARGET_AARCH64_UNKNOWN_LINUX_GNU_LINKER=aarch64-linux-gnu-gcc CC_aarch64_unknown_linux_gnu=aarch64-linux-gnu-gcc
cargo build -q --release --locked -j 8 --target aarch64-unknown-linux-gnu --no-default-features --features native-tls,with-libmdns,alsa-backend
cp target/aarch64-unknown-linux-gnu/release/librespot /work/librespot-arm64
