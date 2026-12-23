#!/bin/bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
BUILD_DIR="$(mktemp -d "${TMPDIR:-/tmp}/milkc-ios-check.XXXXXXXX")"
printf '临时构建目录：%s\n' "$BUILD_DIR"
xcrun swiftc "$ROOT/奶Coo/Models.swift" "$ROOT/奶Coo/DiagnosticsCore.swift" "$ROOT/Tests/Logic/main.swift" -o "$BUILD_DIR/logic-check"
"$BUILD_DIR/logic-check"
xcrun swiftc "$ROOT/奶Coo/Models.swift" "$ROOT/Tests/Logic/endpoint-extra.swift" -o "$BUILD_DIR/endpoint-extra-check"
"$BUILD_DIR/endpoint-extra-check"
xcodebuild -project "$ROOT/MilkCoo.xcodeproj" -scheme MilkCoo -configuration Debug \
  -destination 'generic/platform=iOS Simulator' -derivedDataPath "$BUILD_DIR/derived" CODE_SIGNING_ALLOWED=NO build
cmp "$ROOT/奶Coo/GuideContent.json" "$BUILD_DIR/derived/Build/Products/Debug-iphonesimulator/MilkCoo.app/GuideContent.json"
printf '内置指南内容已与源码逐字节核对。\n'
printf '\n模拟器编译完成。真机签名、安装、行为验证与 IPA 仍需单独完成。\n'
