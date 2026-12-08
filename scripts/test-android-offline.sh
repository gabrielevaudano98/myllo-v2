#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."
package=it.myllo.pilot
test_runner="$package.test/androidx.test.runner.AndroidJUnitRunner"
apk_dir=android/app/build/outputs/apk

if [[ "$(adb get-serialno)" != emulator-* ]]; then
  echo 'Use a disposable Android emulator.' >&2
  exit 1
fi

adb shell cmd connectivity airplane-mode enable
adb shell svc wifi disable
adb shell svc data disable

assert_offline() {
  local network
  for _ in {1..10}; do
    network="$(adb shell dumpsys connectivity | tr -d '\r' | awk '/Active default network:/{print}')"
    if [[ "$network" == *'Active default network: none' ]]; then
      return
    fi
    sleep 1
  done
  printf 'The Android emulator still has a network or its default network state is unavailable. %s\n' "$network" >&2
  return 1
}

assert_offline
adb install "$apk_dir/debug/app-debug.apk"
adb install "$apk_dir/androidTest/debug/app-debug-androidTest.apk"

run_test() {
  local output
  output="$(adb shell am instrument -w -r -e class "$package.OfflineDraftsTest#$1" "$test_runner")"
  printf '%s\n' "$output"
  grep -Fq 'OK (1 test)' <<< "$output"
}

run_test firstLaunchSavesTwoDraftsWithoutNetwork
adb shell am force-stop "$package"
assert_offline
run_test reopensBothDraftsInNewProcessWithoutNetwork
