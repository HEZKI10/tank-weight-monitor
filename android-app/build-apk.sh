#!/usr/bin/env bash
set -euo pipefail

# Build & sign release APK for מערכת שקילה (il.weighing.monitor)
APP_DIR="$(cd "$(dirname "$0")" && pwd)"
SDK_DIR="${ANDROID_HOME:-/opt/android-sdk}"
BUILD_TOOLS="${SDK_DIR}/build-tools/35.0.0"
PLATFORM_JAR="${SDK_DIR}/platforms/android-35/android.jar"

BUILD_DIR="${APP_DIR}/build"
GEN_DIR="${BUILD_DIR}/gen"
OBJ_DIR="${BUILD_DIR}/obj"
DEX_DIR="${BUILD_DIR}/dex"
RES_DIR="${BUILD_DIR}/res"

KEYSTORE="${KEYSTORE_PATH:-${HOME}/.android/weighing-release.keystore}"
KEY_ALIAS="${KEY_ALIAS:-weighing}"
KEY_PASS="${KEY_PASS:-WeighingSys2026!}"

rm -rf "${BUILD_DIR}"
mkdir -p "${GEN_DIR}" "${OBJ_DIR}" "${DEX_DIR}" "${RES_DIR}"

echo "[1/6] Compiling Android resources with aapt2..."
"${BUILD_TOOLS}/aapt2" compile --dir "${APP_DIR}/res" -o "${RES_DIR}/resources.zip"

echo "[2/6] Linking resources and generating R.java..."
"${BUILD_TOOLS}/aapt2" link \
  -I "${PLATFORM_JAR}" \
  --manifest "${APP_DIR}/AndroidManifest.xml" \
  --java "${GEN_DIR}" \
  --min-sdk-version 24 \
  --target-sdk-version 35 \
  -o "${BUILD_DIR}/app-unaligned.apk" \
  "${RES_DIR}/resources.zip"

echo "[3/6] Compiling Java sources..."
javac -source 11 -target 11 \
  -classpath "${PLATFORM_JAR}" \
  -d "${OBJ_DIR}" \
  "${GEN_DIR}/il/weighing/monitor/R.java" \
  "${APP_DIR}/src/il/weighing/monitor/MainActivity.java"

echo "[4/6] Converting bytecode to DEX with d8..."
"${BUILD_TOOLS}/d8" \
  --min-api 24 \
  --lib "${PLATFORM_JAR}" \
  --output "${DEX_DIR}" \
  $(find "${OBJ_DIR}" -name '*.class')

echo "[5/6] Packaging classes.dex and aligning APK..."
(cd "${DEX_DIR}" && zip -q -u "${BUILD_DIR}/app-unaligned.apk" classes.dex)
"${BUILD_TOOLS}/zipalign" -f -p 4 "${BUILD_DIR}/app-unaligned.apk" "${BUILD_DIR}/app-aligned.apk"

echo "[6/6] Signing APK with apksigner..."
if [[ ! -f "${KEYSTORE}" ]]; then
  mkdir -p "$(dirname "${KEYSTORE}")"
  keytool -genkeypair -v \
    -keystore "${KEYSTORE}" \
    -alias "${KEY_ALIAS}" \
    -keyalg RSA \
    -keysize 2048 \
    -validity 10000 \
    -storepass "${KEY_PASS}" \
    -keypass "${KEY_PASS}" \
    -dname "CN=Weighing System, OU=Operations, O=Weighing, L=Israel, C=IL"
fi

OUT_APK="${BUILD_DIR}/weighing-system.apk"
"${BUILD_TOOLS}/apksigner" sign \
  --ks "${KEYSTORE}" \
  --ks-key-alias "${KEY_ALIAS}" \
  --ks-pass "pass:${KEY_PASS}" \
  --key-pass "pass:${KEY_PASS}" \
  --out "${OUT_APK}" \
  "${BUILD_DIR}/app-aligned.apk"

"${BUILD_TOOLS}/apksigner" verify --verbose "${OUT_APK}"
echo "SUCCESS: ${OUT_APK}"
