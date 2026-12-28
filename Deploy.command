#!/bin/sh
cd "$(dirname "$0")" || exit 1
if command -v node >/dev/null; then
  node deploy.mjs
else
  echo 'Install Node.js 22 or newer from https://nodejs.org then run this again.'
fi
printf 'Press Return to close.'
read -r done
