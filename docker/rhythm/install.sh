#!/bin/sh
set -eu
cd /opt/stack
if [ "$1" = mausbot ]; then
    cp /tmp/rhythm/rhythm.patch.yml dsh-rhythm/cordis.patch.yml
fi
apt-get update
apt-get install -y --no-install-recommends build-essential cmake libogg-dev libvorbis-dev
sh dsh-rhythm/worker/build-vgmstream.sh /usr/local/bin/vgmstream-cli
pip3 install --no-cache-dir --break-system-packages 'psarc2feedpak @ git+https://github.com/carelesshangman/psarc2feedpak@356d7f234be3d7dc0f7064b9f8c2df0b12b4b250'
python3 -I -c 'from psarc2feedpak.convert import convert'
rm -rf /var/lib/apt/lists/*
