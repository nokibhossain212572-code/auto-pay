# Auto Pay SMS Manager Android App
This project listens for incoming bKash/Nagad payment SMS and securely forwards matching message text to the Auto Pay API. Device pairing token is encrypted with Android Keystore.

## Build
GitHub Actions builds a debug APK automatically when files in this folder change. Open the repository Actions tab and download the `AutoPay-SMS-Manager-APK` artifact from the completed run. No Android Studio or local SDK is required.

## Notes
- Android 8.0+ (API 26), target SDK 35, Java 17.
- Grant SMS permission and pair the device using a one-time code generated from the Admin panel.
- Turn the listener on after pairing.
- The app deliberately excludes recharge-request SMS. Only supported incoming-credit formats are forwarded.
- Actual bKash/Nagad sender IDs and message formats must be tested on the receiving phone before live use. SMS can be spoofed; SMS-only auto-credit carries fraud risk.


Build workflow is maintained at `.github/workflows/android-sms-manager-apk.yml`.

APK workflow: every push to `main` also triggers a build.
