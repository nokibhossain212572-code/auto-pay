# MobCash Player Notification Integration

After a Servcul deposit is confirmed and the wallet transaction is committed, the backend automatically attempts the company's fixed Partner Check for that same Player ID. The verified Deposit Player card also retains a manual **Send** action.

## Server route

- Automatic trigger: after `POST /api/servcul/deposit` returns a confirmed successful provider result.
- Mini App manual request: `POST /api/mobcash/send`
- Body: `{"playerId":"<numeric player id>"}`
- Requires the normal Auto Pay PRO user JWT.
- Provider request: `GET cashdbcore/VerifyAgent?userId=<playerId>`
- The provider call is made server-side only. Provider credentials are never returned to the browser.
- Per-user rate limit: 5 send attempts per minute.

## Required Cloudflare Worker configuration

Set these as Worker environment variables/secrets:

- `MOBCASH_API_BASE_URL`: the exact HTTPS API base URL supplied/approved by MobCash. It must be the API root to which `cashdbcore/VerifyAgent` is appended. Include any required base path and trailing slash if the provider's documentation requires it.
- `MOBCASH_API_AUTH_HEADER`: optional exact HTTP header name specified by MobCash (for example, only use the header name stated in the company's documentation).
- `MOBCASH_API_AUTH_VALUE`: optional secret value for that header. Store as a secret, not a plain frontend setting.

Do not guess the provider host, authentication scheme, or credentials. If the company's API requires a different signing scheme, query parameters, or request headers than a single configured header, this adapter must be updated to match the official specification before use.

## Response handling

The Android APK's Retrofit model describes:

- `Success`: boolean
- `Message.MesId`: integer
- `Message.Message`: string

The Mini App reports **sent** only when the upstream HTTP response succeeds and `Success === true`. Notification failure does not undo or change the status of an already confirmed deposit; the deposit response carries a separate `notification.status` (`sent`, `failed`, `unknown`, or `not_configured`). A timeout is shown as **unknown**; check the player's MobCash inbox before retrying to avoid duplicate messages.

## Important distinction

The inspected APK exposes `VerifyAgent` through the Envelope/Partner Check action. It does not establish that this sends a mobile-network SMS/OTP. It is treated here as the MobCash account message/partner-check workflow shown in the APK.
