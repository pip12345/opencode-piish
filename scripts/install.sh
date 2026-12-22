#!/usr/bin/env sh
# Copies plugins and skills from this repo into the OpenCode config folder
# (~/.config/opencode, or $XDG_CONFIG_HOME/opencode). Plugins go to
# <config>/<name>, skills to <config>/skills/<name>. The code that convo-tree
# and handoff share (plugins/compaction) is installed along with either.
#
#   scripts/install.sh                 everything
#   scripts/install.sh convo-tree ...  only these plugins or skills
#
# Each folder is copied next to its destination first and then swapped in
# with a rename, so a running OpenCode never loads a half-copied plugin.
set -eu

config="${XDG_CONFIG_HOME:-$HOME/.config}/opencode"
repo="$(cd "$(dirname "$0")/.." && pwd)"

if [ "$#" -eq 0 ]; then
  set -- $(cd "$repo/plugins" && ls -d */ | tr -d /) $(cd "$repo/skills" && ls -d */ | tr -d /)
fi

case " $* " in
  *" compaction "*) ;;
  *" convo-tree "* | *" handoff "*) set -- compaction "$@" ;;
esac

install_dir() { # source, destination
  staging="$(dirname "$2")/.$(basename "$2").installing"
  previous="$(dirname "$2")/.$(basename "$2").previous"
  mkdir -p "$(dirname "$2")"
  rm -rf "$staging" "$previous"
  cp -R "$1" "$staging"
  if [ -e "$2" ]; then mv "$2" "$previous"; fi
  mv "$staging" "$2"
  rm -rf "$previous"
  echo "installed $(basename "$2") -> $2"
}

for name in "$@"; do
  if [ -d "$repo/plugins/$name" ]; then
    install_dir "$repo/plugins/$name" "$config/$name"
  elif [ -d "$repo/skills/$name" ]; then
    install_dir "$repo/skills/$name" "$config/skills/$name"
  else
    echo "No plugin or skill named '$name' in $repo" >&2
    exit 1
  fi
done
