# MobCash Partner Check Integration

## Evidence from the original MobCash_64 APK archive

The supplied APK archive includes `libnative-lib.so` for arm64-v8a, armeabi-v7a, x86, and x86_64. The arm64 library is an Android AArch64 ELF shared object and exports these JNI methods:

- `KeyStoreManager.getApiSource()`
- `KeyStoreManager.getApiKey()`
- `KeyStoreManager.getApiInnerSource()`
- `KeyStoreManager.getDynamicSourceFirst()`
- `KeyStoreManager.getDynamicSourceSecond()`

The native library contains opaque encoded values rather than readable API URLs. The APK's DEX code references AES/CBC/PKCS7Padding and `/static/status.json`, indicating that API source selection/decryption is part of the app's runtime logic. Static inspection alone has not established the currently active API host or the provider-approved authentication contract. No native key, token, or app-impersonation credential is copied into this project.

## Partner Check request evidence

The Android client declares:

- Method: `GET`
- Relative path: `cashdbcore/VerifyAgent`
- Query: `userId` (numeric Player ID)
- Response model: `Success`, `Message.MesId`, and `Message.Message`
- Permission field: `verifyAgent`

The declaration itself does not establish a Cashdesk ID, request body, or the complete authentication requirements for this request.

## Mini App adapter currently present

- Manual request: `POST /api/mobcash/send`
- Body: `{"playerId":"<numeric player id>" }`
- Requires a signed-in Auto Pay PRO user.
- Rate limited to 5 requests per minute per user.
- Reports sent only when the upstream HTTP response is successful and JSON has `Success === true`.
- Timeouts are reported as unknown; the recipient's message should be checked before retrying.
- Partner Check remains separate from deposits; a successful deposit does not automatically trigger it.

## Required provider configuration

The Worker adapter currently expects these server-side settings:

- `MOBCASH_API_BASE_URL`: exact HTTPS API root confirmed by MobCash/the provider; `cashdbcore/VerifyAgent` is appended.
- `MOBCASH_API_AUTH_HEADER`: exact header name, only if specified by the provider.
- `MOBCASH_API_AUTH_VALUE`: corresponding provider-issued secret value.

These are adapter configuration fields, not confirmed values recovered from the APK. Do not guess the host, header, token, signature, or attempt to impersonate a MobCash client. The integration is not operational until the provider confirms the API host and authentication method, the Worker secrets are set, and a permitted test Player ID returns `Success: true`.

## Other notification-related endpoints found

The app also declares `Pushes/GetAll`, `Pushes/Get`, `DevicesStorage/UpsertDeviceToken`, and `Pushes/SetStatus`. These appear to be push retrieval, device-token, and status operations; the supplied evidence does not identify them as the Partner Check send operation.
