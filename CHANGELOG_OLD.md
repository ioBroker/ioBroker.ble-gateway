# Older changes
## 0.4.0 (2026-12-21)
* (@GermanBluefox) GATT proxy: new command `gattWriteAndSubscribe` writes a characteristic and subscribes to another one on the write response, in one step on the own controller and in the app of a remote radio. Matter devices need it for their handshake (BTP). `getStatus` lists it in `features`, `gattConnect` accepts `writeAndSubscribe` to pass over radios that cannot do it
* (@GermanBluefox) `unsubscribe` without a subscription id also closes the GATT connections made through remote radios

## 0.3.0 (2026-12-17)
* (@GermanBluefox) Remote radios: apps (ioBroker.visu for Android) register through the web adapter's socket and deliver the advertisements they receive; subscribers get them like those of the own controller, `blePacket.radio` names the radio
* (@GermanBluefox) New Bluetooth adapter setting "None": the gateway uses only remote radios and needs no Bluetooth on the host
* (@GermanBluefox) `getStatus` lists the remote radios; new states `info.radios` and `radios.<id>.connected`
* (@GermanBluefox) GATT through remote radios: a radio that offers it and that the user allowed (`radios.<id>.allowGatt`) connects devices for the gateway; `gattConnect` keeps a device the own controller hears on it unless a radio hears it 10 dB louder, takes a radio where the own controller does not hear it, or the one named in `radio`

## 0.2.1 (2026-12-02)
* (@GermanBluefox) The settings page is translated into all languages (the translation files held texts of another adapter)
* (@GermanBluefox) The controller is passed to noble directly instead of through the environment variable `NOBLE_HCI_DEVICE_ID`
* (@GermanBluefox) All timers run on the adapter's `setTimeout`/`setInterval`/`delay`, so js-controller clears them when the adapter stops. The client helper uses the adapter's `setTimeout`/`clearTimeout` too

## 0.2.0 (2026-12-02)
* (@GermanBluefox) GATT proxy: `gattConnect` accepts the MTU to request and reports the negotiated MTU, which is now the smaller of both sides (noble took the device's MTU, so larger writes were sent in one packet and long reads ended too early)
* (@GermanBluefox) GATT proxy: new commands `gattDescriptors`, `gattReadDescriptor` and `gattWriteDescriptor`, and `gattSubscribe` with `passive` for devices that notify without a CCCD
* (@GermanBluefox) GATT proxy: an error response of the device fails the command at once instead of after a timeout; an "Invalid PDU" response no longer blocks the connection, and a failed long write is cancelled instead of committing the parts already sent
* (@GermanBluefox) 16-bit UUIDs below 0x1000 are reported with leading zeros (`00ff` instead of `ff`)
* (@GermanBluefox) Name prefixes of a subscription filter are compared case-insensitively as documented; before, a prefix with capital letters (e.g. `Govee`) never matched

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
