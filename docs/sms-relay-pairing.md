# Auto Pay SMS Manager secure pairing

The Worker keeps `SMS_RELAY_SECRET` server-side. Never put it in the Android APK, GitHub, or a device setting.

## Admin: issue a one-time code

Call this with the normal Auto Pay admin JWT:

```http
POST /api/sms-bridge/admin/pair-codes
Authorization: Bearer ADMIN_JWT
Content-Type: application/json

{"expires_minutes":10}
```

The response contains a one-time `pairing_code`. It expires after the requested interval (2–30 minutes) and can be used once. Show it to the person pairing the phone; do not log or publish it.

## Android app: pair the phone

```http
POST /api/sms-bridge/pair
Content-Type: application/json

{"code":"ONE_TIME_CODE","device_name":"Auto Pay SMS Manager"}
```

The response returns `device_token` once. The Android app must store it using Android Keystore-backed encrypted storage and send it as `X-SMS-Device-Token` on relay requests. Do not store it in plain preferences, logs, backups, or source code.

## Authenticated relay calls

- `POST /api/sms-bridge/verify`
- `GET /api/sms-bridge/requests/count`
- `GET /api/sms-bridge/history`

All require `X-SMS-Device-Token: DEVICE_TOKEN`.

## Admin device management

- `GET /api/sms-bridge/admin/devices` lists paired devices (never tokens).
- `POST /api/sms-bridge/admin/devices/{id}/revoke` revokes a device immediately.

## Payment safety

An SMS event is only a signal, not proof of payment. The bridge records/matches it but does not credit a wallet. An admin must independently verify the transaction in the official provider merchant app/statement before approving it. Duplicate provider transaction IDs are blocked. Unsupported SMS templates remain for review; mobile recharge notifications are not treated as incoming payments.

## Current integration boundary

The backend pairing API is ready, but the Android app must still implement the pairing-code screen, Keystore-backed token storage, and the device-token header. Until that app update is installed and tested, do not use the old shared-secret header in a distributed APK.
