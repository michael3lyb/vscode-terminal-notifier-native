#!/usr/bin/env bash
# Mock helper for end-to-end integration test. Emits a 'ready' with granted permission,
# then after 1s emits a synthetic click event — the extension should route it via
# the URI path. Ignores stdin.
set -eu

printf '%s\n' '{"type":"ready","permission":"granted"}'

# Wait for the extension to register subscribers (specifically the clicked handler).
sleep 1

printf '%s\n' '{"type":"clicked","id":"mock-click-1","userInfo":{"tid":"mock-tid","folder":"/tmp","extId":"yibai.terminal-notifier-native"}}'

# Stay alive (we're a "helper") so the extension doesn't restart us.
# Read stdin forever so we EOF only when parent closes.
while read -r _line; do
    :
done
