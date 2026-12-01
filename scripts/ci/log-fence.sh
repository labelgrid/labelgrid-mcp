#!/usr/bin/env bash
# Print a Markdown code fence longer than any backtick run in a file (at least
# three backticks), so the file's text cannot close the fence early.
#
# Usage: log-fence.sh <file>
#
# grep runs in text mode (-a) under the C locale: a file grep would otherwise
# classify as binary (a NUL byte) or as badly encoded (a multi-byte character
# cut short) still has its backtick runs counted.
set -eu

file=$1
longest=$(LC_ALL=C grep -aoE '`+' "$file" | awk '{ if (length($0) > m) m = length($0) } END { print m + 0 }')
width=$((longest + 1))
if [ "$width" -lt 3 ]; then width=3; fi
printf "%${width}s\n" '' | tr ' ' '`'
