/** Branding and distribution constants. */
export const NAME = "adb-autolink";
export const VERSION = "0.6.3";
/** Android companion app (turns Wireless debugging on when the phone joins a whitelisted Wi-Fi). */
export const COMPANION_APP_NAME = "ADB Autolink";
export const COMPANION_PACKAGE = "dev.adbautolink.companion";
export const COMPANION_APK_URL = `https://github.com/SeokpilYoon/adb-autolink/releases/download/v${VERSION}/adb-autolink.apk`;
/** SHA-256 of that APK, written by `node scripts/release.mjs pin`; `publish` refuses a mismatch. */
export const COMPANION_APK_SHA256 = "6240e2e2130de7ab8a66c545d975861d9df9b427c06ef24244f0d93a606ee49f";
/** Illustrated wireless debugging setup guide; one page per locale, English without a suffix. */
export const GUIDE_URL_BASE = "https://github.com/SeokpilYoon/adb-autolink/blob/main/docs/guide/wireless-debugging";
