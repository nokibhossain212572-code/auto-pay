# MobCash Partner Check Integration

## What the Android ZIP establishes

The inspected APK declares the Partner Check request as:

- Method: `GET`
- Relative path: `cashdbcore/VerifyAgent`
- Query: `userId` (numeric Player ID)
- Response model: `Success`, `Message.MesId`, and `Message.Message`

The APK also contains a permission field serialized as `verifyAgent`. The request declaration itself does not show a Cashdesk ID, request body, or explicit auth header.

## Mini App action

- Manual request: `POST /api/mobcash/send`
- Body: `{"playerId":"<numeric player id>" }`
- Requires the signed-in Auto Pay PRO user.
- Rate limited to 5 requests per minute per user.
- The app reports sent only when the upstream HTTP response is successful and the response JSON has `Success === true`.
- Timeouts are reported as unknown; check the recipient's message inbox before retrying.

Partner Check is deliberately separate from deposits. A successful deposit does not automatically send a Partner Check.

## Configuration and unresolved provider details

The Android ZIP does not contain the native library `libnative-lib.so`, which supplies the API source/key methods. The encrypted/dynamic API source is therefore not recoverable from this ZIP alone. The inspected Retrofit declaration also does not establish how the active Cashdesk identity is authenticated or associated with the request.

The Worker currently accepts these server-side settings:

- `MOBCASH_API_BASE_URL`: exact HTTPS API root approved by the provider; `cashdbcore/VerifyAgent` is appended.
- `MOBCASH_API_AUTH_HEADER`: exact header name only if specified by the provider.
- `MOBCASH_API_AUTH_VALUE`: corresponding secret value.

These are adapter configuration placeholders, not values discovered from the APK. Do not guess the API host, token, header, or signature. The integration cannot be considered operational until the provider confirms the API host and authentication method, the Worker secrets are set, and a permitted test Player ID returns `Success: true`.

## Other notification endpoints found in the ZIP

The app also declares `Pushes/GetAll`, `Pushes/Get`, `DevicesStorage/UpsertDeviceToken`, and `Pushes/SetStatus`. These are notification retrieval/device-token/status operations; the ZIP evidence does not identify them as the Partner Check send operation.
