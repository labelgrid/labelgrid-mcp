#!/usr/bin/env bash
# Classify one run of scripts/check-api-coverage.mjs for the scheduled drift
# job, from its exit status and its stderr log.
#
# Usage: classify-drift-log.sh <exit status> <log file>
# Prints two lines in the form $GITHUB_OUTPUT takes:
#   outcome=clean|drift|unavailable|internal
#   digest=<12 hex characters of the sorted failure lines>
#
# A failure line is an indented line under a "check-api-coverage: FAILED"
# heading. Node exits 1 on its own when the script cannot load, so exit 1 is
# drift only when the log holds at least one failure line; otherwise it is an
# internal error. Exit 2 means the document could not be read; any other
# non-zero status is an internal error.
set -eu

rc=$1
log=$2

failure_lines() {
  awk '/^check-api-coverage: FAILED/ { f = 1; next } /^check-api-coverage:/ { f = 0 } f && /^  / { print }' "$log"
}

if command -v sha256sum >/dev/null 2>&1; then
  sha256() { sha256sum; }
else
  sha256() { shasum -a 256; }
fi

count=$(failure_lines | wc -l | tr -d ' ')
case "$rc" in
  0) outcome=clean ;;
  1) if [ "$count" -gt 0 ]; then outcome=drift; else outcome=internal; fi ;;
  2) outcome=unavailable ;;
  *) outcome=internal ;;
esac

echo "outcome=$outcome"
echo "digest=$(failure_lines | sort | sha256 | cut -c1-12)"
