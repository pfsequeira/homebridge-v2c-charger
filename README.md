# homebridge-v2c-charger

Homebridge plugin that lets you **lock and unlock a V2C Trydan EV charger from Apple Home (HomeKit)**.

It talks to the charger directly over your **local network** using the V2C local HTTP API. No V2C cloud, no account and no API key are needed.

## Features

- One HomeKit **lock** accessory (default name **Car Charger**):
  - **Locked** = the charger is disabled (`Locked` = 1 in the charger API).
  - **Unlocked** = the charger is enabled (`Locked` = 0).
- The lock state is read periodically from the charger, so changes made in the V2C app are reflected in HomeKit.
- Every lock/unlock command is confirmed by reading the charger back. If the charger does not confirm, HomeKit shows an error instead of a wrong state.
- If the charger stops answering, the accessory reports "No Response" instead of a stale state.
- The plugin only ever reads `/RealTimeData` and writes `Locked`. It never changes any other charger setting.

> Locking the charger while a car is charging stops the charge. Unlocking lets charging resume if nothing else (pause, schedule) holds it.

## Requirements

- Homebridge 1.8 or 2.x
- Node.js 20.19+, 22.13+, 24 or 26
- A V2C Trydan charger with firmware 2.1.16 or newer (local HTTP API), reachable from the Homebridge host
- A fixed IP address for the charger (DHCP reservation in your router is recommended)

## Installation

This plugin is **not published on npm yet**. Until it is, install it from the GitHub repository tarball, or from a release tarball built with `npm pack`:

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
| `host` | required | Local IP address or host name of the charger, without port. `ip` is accepted as an alias. |
| `pollInterval` | `10` | Seconds between reads of the charger state (5 to 300). |

## Pairing

If the plugin runs as a child bridge, open the Home app on an iPhone or iPad connected to your home Wi-Fi, choose **Add Accessory**, and scan the child bridge QR code shown in the Homebridge UI (or enter its setup code). The **Car Charger** lock then appears in Home.

## Known limitation

The plugin relies on the charger accepting `GET /write/Locked=0|1`. On at least one Trydan (firmware 2.5.2) the charger answered `OK` to the unlock command, both over HTTP and over Modbus TCP (register 6011), but stayed locked. If lock/unlock does nothing, check in the V2C app whether the charger can be unlocked from there, and open an issue with the firmware version.

## Local API used

From the official V2C Trydan "Datamanager Modbus TCP & RTU / HTTP" specification:

| Action | Request |
| --- | --- |
| Read state | `GET http://<charger>/RealTimeData` (JSON, field `Locked`: 0 = enabled, 1 = disabled) |
| Lock | `GET http://<charger>/write/Locked=1` |
| Unlock | `GET http://<charger>/write/Locked=0` |

You can check the charger from any computer on the same network by opening `http://<charger-ip>/RealTimeData` in a browser.

## Disclaimer

Independent, unofficial community project. Not affiliated with or endorsed by V2C.

## License

MIT
