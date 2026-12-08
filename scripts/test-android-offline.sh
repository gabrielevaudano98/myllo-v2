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
run_test reopensBothDraftsInNewProcessWithoutNetwork
