#!/bin/sh
# Bundle the app into dist/ for a Neon Function. Run `npm ci` at the repo root first.
set -e
cd "$(dirname "$0")"
rm -rf dist
mkdir -p dist/app/lib dist/public/icons
npx esbuild entry.cjs --bundle --platform=node --target=node24 --outfile=dist/app/lib/app.cjs --external:pg-native --log-level=warning
cp wrapper.mjs dist/index.mjs
cp -r ../../public dist/app/public
cp -r ../../src/migrations dist/app/migrations
# The bundle has one __dirname; the share page looks two levels up for this icon.
cp ../../public/icons/icon-512.png dist/public/icons/
