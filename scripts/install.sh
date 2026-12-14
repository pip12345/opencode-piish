#!/usr/bin/env sh
# Copies plugins from this repo into the OpenCode config folder
# (~/.config/opencode, or $XDG_CONFIG_HOME/opencode).
#
#   scripts/install.sh                 all plugins
#   scripts/install.sh convo-tree ...  only these
#
# Each plugin is copied next to its destination first and then swapped in
# with a rename, so a running OpenCode never loads a half-copied plugin.
set -eu

dest="${XDG_CONFIG_HOME:-$HOME/.config}/opencode"
repo="$(cd "$(dirname "$0")/.." && pwd)"

if [ "$#" -eq 0 ]; then
  set -- $(cd "$repo/plugins" && ls -d */ | tr -d /)
fi

mkdir -p "$dest"
for name in "$@"; do
  src="$repo/plugins/$name"
  if [ ! -d "$src" ]; then
    echo "No plugin named '$name' in $repo/plugins" >&2
    exit 1
  fi
  staging="$dest/.$name.installing"
  previous="$dest/.$name.previous"
  rm -rf "$staging" "$previous"
  cp -R "$src" "$staging"
  if [ -e "$dest/$name" ]; then mv "$dest/$name" "$previous"; fi
  mv "$staging" "$dest/$name"
  rm -rf "$previous"
  echo "installed $name -> $dest/$name"
done
