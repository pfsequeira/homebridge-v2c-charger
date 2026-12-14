# homebridge-v2c-charger

Homebridge plugin that lets you **lock and unlock a V2C Trydan EV charger from Apple Home (HomeKit)**.

- **Commands** (lock / unlock) are sent through the **V2C Cloud API**, using your personal API key.
- **State** is read from the charger on your **local network** (`GET /RealTimeData`) when you set its IP address, so polling does not use the cloud quota. Without a local IP, the state is read from the V2C Cloud every 60 s.

## Why the cloud?

The V2C local HTTP API documents `GET /write/Locked=0|1`, and version 1.0.0 of this plugin used it. On at least one Trydan with **firmware 2.5.2**, the charger answered `OK` (HTTP 200) to the local unlock command, both over HTTP and over Modbus TCP (register 6011), but **stayed locked**. The same unlock sent through the V2C Cloud API worked within a few seconds. The V2C app also uses the cloud. That is why commands go through the V2C Cloud API.

## Features

- One HomeKit **lock** accessory (default name **Car Charger**):
  - **Locked** = the charger is disabled (`Locked` = 1).
  - **Unlocked** = the charger is enabled (`Locked` = 0).
- The lock state is refreshed periodically, so changes made in the V2C app are reflected in HomeKit.
- HomeKit requests are answered immediately; the command is then sent and confirmed in the background, and the tile is updated with the real state.
- If the charger state cannot be read, the accessory reports "No Response" instead of a stale state.
- The plugin only locks or unlocks the charger. It never changes any other charger setting.

> Locking the charger while a car is charging stops the charge.

## Requirements

- Homebridge 1.8 or 2.x
- Node.js 20.19+, 22.13+, 24 or 26
- A V2C Cloud account with the charger paired, and a **V2C Cloud API key**
- Internet access from the Homebridge host (for commands)
- Optional: the charger's local IP address, reachable from the Homebridge host (for fast local state reads). A fixed IP address (DHCP reservation in your router) is recommended.

## Getting the V2C Cloud API key

1. Sign in at [v2c.cloud](https://v2c.cloud).
2. Open the **API** section in the left-hand menu and generate your API key.
3. Paste it into the plugin setting **V2C Cloud API key**.

Keep the key private: anyone who has it can control the chargers of your account. It is stored in the Homebridge `config.json`.

**Rate limit:** the V2C Cloud API allows **1000 calls per day** per user. The plugin uses the cloud for each lock/unlock command (plus state reads only when no local IP is configured, at most one per minute), and it never exceeds 900 cloud calls per day. It logs a warning when fewer than 100 calls remain that day.

## Installation

This plugin is **not published on npm yet**. Until it is, install it from the GitHub repository:

```bash
sudo npm install -g https://github.com/pfsequeira/homebridge-v2c-charger/archive/refs/heads/main.tar.gz
```

(Adjust `sudo` and the Homebridge plugin directory to your installation; on `hb-service` installs the plugins live in `/var/lib/homebridge`.)

Running as its own **child bridge** is recommended, so a problem with this plugin cannot affect your other accessories.

## Configuration

Through the plugin settings in the Homebridge UI, or in `config.json`:

```json
{
  "platforms": [
    {
      "platform": "V2CCharger",
      "name": "Car Charger",
      "apiKey": "YOUR_V2C_CLOUD_API_KEY",
      "deviceId": "DYVQ29",
      "host": "192.168.0.186",
      "pollInterval": 10
    }
  ]
}
```

| Option | Default | Description |
| --- | --- | --- |
| `platform` | required | Must be `V2CCharger`. |
| `name` | `Car Charger` | Name of the HomeKit lock accessory (also the platform name in the logs). |
| `apiKey` | required for commands | V2C Cloud API key. Without it the lock state is shown but lock/unlock is refused. |
| `deviceId` | auto | V2C device ID of the charger. If empty, it is detected from the chargers paired with your account (`GET /pairings/me`): the one matching the local charger ID, or the only paired charger. |
| `host` | none | Local IP address or host name of the charger, used only to read the state. `ip` is accepted as an alias. |
| `pollInterval` | `10` | Seconds between local reads of the charger state (5 to 300). Without `host`, the cloud is polled every 60 s. |

## Pairing

If the plugin runs as a child bridge, open the Home app on an iPhone or iPad connected to your home Wi-Fi, choose **Add Accessory**, and scan the child bridge QR code shown in the Homebridge UI (or enter its setup code). The **Car Charger** lock then appears in Home.

## APIs used

| Action | Request |
| --- | --- |
| List paired chargers | `GET https://v2c.cloud/kong/v2c_service/pairings/me` (header `apikey`) |
| Lock / unlock | `POST https://v2c.cloud/kong/v2c_service/device/locked?deviceId=<id>&value=1` (lock) or `value=0` (unlock) |
| Read state from the cloud | `GET https://v2c.cloud/kong/v2c_service/device/reported?deviceId=<id>` (field `locked`) |
| Read state locally | `GET http://<charger>/RealTimeData` (field `Locked`: 0 = enabled, 1 = disabled) |

Cloud API documentation: [api.v2charge.com](https://api.v2charge.com/).

## Disclaimer

Independent, unofficial community project. Not affiliated with or endorsed by V2C.

## License

MIT
