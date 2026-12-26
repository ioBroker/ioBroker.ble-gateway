# Older changes
## 0.1.3 (2026-11-28)
* (@GermanBluefox) The Bluetooth controller is registered as used with js-controller 8, so other adapters (e.g. bluetooth-player) leave it alone. Controllers that other instances use are marked in the list and give a warning

## 0.1.2 (2026-11-23)
* (@GermanBluefox) Updated packages

## 0.1.1 (2026-11-23)
* (@GermanBluefox) Corrected the translations of the 0.1.0 release notes; releases are published to npm with trusted publishing now.

## 0.1.0 (2026-11-23)
* (@GermanBluefox) Initial version — passive advertisement gateway with message-based subscribe/unsubscribe.
* (@GermanBluefox) GATT proxy: other adapters can connect, read, write and receive notifications through the gateway.
* (@GermanBluefox) Fixed: the configured controller MAC was sometimes not found (HCI sockets were closed twice), and concurrent subscribers could start the scan twice.
* (@GermanBluefox) The gateway recovers by itself when the controller drops off or the scan stops delivering advertisements.
* (@GermanBluefox) Packets carry the `connectable` flag, and the `serviceUuids` filter also matches service data UUIDs (needed by the ble adapter).
* (GermanBluefox) Replaced the telegram project context in the Copilot instructions and fixed the duplicate-issue check of the Copilot template workflow (#51)
