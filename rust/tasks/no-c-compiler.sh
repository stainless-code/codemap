#!/bin/sh
# Stands in for a C compiler and `ar`. Clippy links nothing, so an empty object
# is enough, and Windows code can be checked on any machine.
while [ $# -gt 0 ]; do
  [ "$1" = -o ] && : > "$2"
  shift
done
