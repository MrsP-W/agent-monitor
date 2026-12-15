#!/bin/bash
# Apply the native icon assets before signing the enclosing app.
set -eu
bundle="$1"
assets="$2"
test -f "$assets/Assets.car" && test -f "$assets/AppIcon.icns"
cp "$assets/Assets.car" "$assets/AppIcon.icns" "$bundle/Contents/Resources/"
/usr/bin/plutil -insert CFBundleIconName -string AppIcon "$bundle/Contents/Info.plist" 2>/dev/null || /usr/bin/plutil -replace CFBundleIconName -string AppIcon "$bundle/Contents/Info.plist"
/usr/bin/plutil -replace CFBundleIconFile -string AppIcon.icns "$bundle/Contents/Info.plist"
