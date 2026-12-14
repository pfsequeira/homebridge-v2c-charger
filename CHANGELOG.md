# Changelog

## 1.1.0

- Lock and unlock commands are now sent through the V2C Cloud API (`POST /device/locked`), because on some chargers (observed on firmware 2.5.2) the local `GET /write/Locked=0` command is acknowledged but ignored.
- New options: `apiKey` (V2C Cloud API key, secret) and `deviceId` (optional, auto-detected from `GET /pairings/me`).
- `host` is now optional and only used to read the lock state locally; without it the state is read from `GET /device/reported` every 60 s.
- Cloud calls are serialized, spaced by at least 2 s and capped below the 1000 calls/day limit; the plugin warns when fewer than 100 calls remain.
- HomeKit lock/unlock requests are answered immediately; the command and its confirmation run in the background (no more "slow write handler" warning).

## 1.0.0

- First release: HomeKit lock for a V2C Trydan charger over the local HTTP API (`/RealTimeData`, `/write/Locked=0|1`).
