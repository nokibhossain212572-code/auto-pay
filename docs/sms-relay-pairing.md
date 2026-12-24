# Auto Pay SMS Manager — personal bKash/Nagad setup

The Android SMS Manager runs on the single phone that receives both the personal bKash and Nagad SMS. Both SIMs must deliver incoming-money SMS to this phone.

## One-time device pairing

Pairing is a one-time installation/security step, not an approval step for every payment. The admin issues a short-lived code once:

```http
POST /api/sms-bridge/admin/pair-codes
Authorization: Bearer ADMIN_JWT
Content-Type: application/json

{"expires_minutes":10}
```

Enter the returned code in Auto Pay SMS Manager. The app exchanges it at `POST /api/sms-bridge/pair` and stores the returned device token using Android Keystore-backed encrypted storage. Do not put `SMS_RELAY_SECRET` in the APK.

## Automatic payment behavior

1. A user selects bKash or Nagad and enters the sender's 11-digit number in the Mini App.
2. The Mini App creates a five-minute Add Balance request.
3. The paired phone forwards a supported incoming-money SMS.
4. If provider, sender number, and the active five-minute request match, the backend credits the amount parsed from the SMS automatically. The wallet update, transaction ledger, SMS event, and audit log are written in one database transaction.
5. Duplicate provider transaction IDs are blocked.
6. A matching SMS arriving after the five-minute window is held as `matched_pending_review` for Admin review. An unmatched SMS is not credited.
7. Mobile recharge request notifications are excluded and never credited.

Admin does not approve normal matching payments. Admin only handles late or unmatched cases that appear in the review queue.

## Authenticated relay calls

- `POST /api/sms-bridge/verify`
- `GET /api/sms-bridge/requests/count`
- `GET /api/sms-bridge/history`

All require `X-SMS-Device-Token: DEVICE_TOKEN`.

## Device management

- `GET /api/sms-bridge/admin/devices` lists paired devices (never tokens).
- `POST /api/sms-bridge/admin/devices/{id}/revoke` revokes a device.

## Important limitations

This is personal-account SMS matching, not direct bKash/Nagad provider-side verification. It trusts the SMS received by the paired phone. SMS can be spoofed, delayed, or incorrectly formatted, so this is weaker than an official provider API. Test with a small amount first and independently confirm the deposit in the official bKash/Nagad app. Do not use SMS-only auto-credit for high-value payments without accepting this risk.

The supplied bKash incoming-money template is supported. The only supplied Nagad example so far was a mobile-recharge request, which is intentionally excluded; a genuine Nagad money-received SMS is still needed to verify Nagad's exact template.
