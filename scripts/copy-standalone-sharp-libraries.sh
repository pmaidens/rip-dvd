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
