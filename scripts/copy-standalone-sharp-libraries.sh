#!/bin/sh

set -eu

workspace=${1:?Workspace path required}
standalone=${2:?Standalone path required}
platform=$(node -p 'process.platform')

# Next traces Sharp's JavaScript but can omit its dynamically loaded libvips.
for source in "$workspace"/node_modules/.pnpm/@img+sharp-libvips-"$platform"-*/node_modules/@img/sharp-libvips-"$platform"-*/lib; do
  test -d "$source"
  destination="$standalone/${source#"$workspace"/}"
  mkdir -p "$destination"
  cp -a "$source/." "$destination/"
done

# The native add-on looks for libvips next to its own @img package.
for link in "$workspace"/node_modules/.pnpm/@img+sharp-"$platform"-*/node_modules/@img/sharp-libvips-"$platform"-*; do
  test -L "$link"
  destination="$standalone/${link#"$workspace"/}"
  if [ ! -e "$destination" ]; then
    ln -s "$(readlink "$link")" "$destination"
  fi
done
