// Shared types for the ble-gateway adapter and its subscriber clients.

/** Adapter instance configuration (admin/jsonConfig.json + io-package.json native). */
export interface BleGatewayAdapterConfig {
    /**
     * HCI device selector. Either a controller MAC (BD_ADDR, e.g. "AA:BB:CC:DD:EE:FF") —
     * stable across reboots — or a numeric hciX index for legacy configs, or "none":
     * no controller of its own, only remote radios.
     */
    hciDevice: number | string;
    /** Duration (ms) of the one-shot diagnostic scan triggered from the admin UI. */
    scanDurationMs: number | string;
    /** Explicit Linux opt-in to persistent bonding with local worker handover. */
    enableBonding?: boolean;
}

/**
 * Advertisement filter. All set criteria are AND-combined; within a single list
 * the match is OR (any entry). An empty filter matches every advertisement.
 */
export interface BleFilter {
    /** Lowercased MAC addresses (the most common case). */
    macs?: string[];
    /** Match if the advertisement exposes any of these (short or long) service UUIDs. */
    serviceUuids?: string[];
    /** Match if the advertised local name starts with any of these (case-insensitive). */
    namePrefixes?: string[];
    /** Match if the manufacturer company id (LE, first two bytes of manufacturerData) equals this. */
    manufacturerId?: number;
}

/**
 * A single advertisement packet delivered to a subscriber via `sendTo(..., 'blePacket', packet)`.
 * Binary fields are HEX strings because Buffers are not cleanly serialisable over the message bus.
 */
export interface BlePacket {
    /** Id of the subscription that matched this advertisement. */
    subscriptionId: string;
    /** Lowercased MAC address. */
    address: string;
    addressType: string;
    rssi: number;
    /** Date.now() when the gateway received the advertisement. */
    ts: number;
    /**
     * Which radio heard it: "local" for the gateway's own controller, otherwise
     * the id of a remote radio (an app that registered as one) or
     * "<instance>:<gatewayId>" for a receiver of another adapter, e.g.
     * "esphome.0:proxy-og". Gateways before 0.3.0 do not send it.
     */
    radio?: string;
    /**
     * Every radio that heard the device in the last 30 s with the signal it
     * measured last, strongest first. A packet several radios heard is delivered
     * once, so this is where the signal of the others is.
     */
    receivers?: BleReceiver[];
    /** Whether the device accepts connections (advertising type). */
    connectable?: boolean;
    localName?: string;
    txPowerLevel?: number;
    serviceUuids?: string[];
    /**
     * HEX string of the raw manufacturer data, or undefined if none. An advertisement with
     * several manufacturer data blocks is delivered as one packet per block.
     */
    manufacturerData?: string;
    /** Service data entries, each `data` field is a HEX string. */
    serviceData?: { uuid: string; data: string }[];
}

/** A radio that heard a device, see `BlePacket.receivers`. */
export interface BleReceiver {
    /** As in `BlePacket.radio`. */
    radio: string;
    rssi: number;
    /** Date.now() when it last heard the device. */
    ts: number;
}

/** Payload of a `subscribe` message (subscriber → gateway). */
export interface SubscribePayload {
    /** Unique id per subscriber. Re-using an id replaces the previous subscription. */
    subscriptionId: string;
    filter: BleFilter;
    /**
     * Minimum delay (ms) between two packets with the same address and manufacturer company id on
     * this subscription. 0 = deliver all.
     */
    minIntervalMs?: number;
}

/** Payload of an `unsubscribe` message. Omitting subscriptionId removes all of the sender's subscriptions. */
export interface UnsubscribePayload {
    subscriptionId?: string;
}

/** Payload of `gateway:advertisements`: what a receiver of another adapter heard. */
export interface GatewayAdvertisementsPayload {
    /** The receiver within the sending instance: 1 to 64 letters, digits, "_", "-" or ".". */
    gatewayId: string;
    /** At most 500. Empty: nothing heard, but still there. */
    items: {
        /** MAC address, e.g. "a4:c1:38:12:34:56". */
        address: string;
        /** Default "unknown". */
        addressType?: 'public' | 'random' | 'unknown';
        /** Signal strength in dBm. */
        rssi: number;
        /** The raw AD structures in base64, optionally followed by those of the scan response. */
        data: string;
        /** Whether the device accepts connections, if known. */
        connectable?: boolean;
    }[];
}

/** Answer of `gateway:advertisements`. `rejected` items were invalid and skipped. */
export type GatewayAdvertisementsAnswer =
    | { ok: true; accepted: number; rejected: number }
    | { error: string; code: 'INVALID_PAYLOAD' };

/** Payload of `gateway:announce`: which receivers of another adapter can connect devices. */
export interface GatewayAnnouncePayload {
    protocol: 'ble-gateway/1';
    /** At most 100. */
    gateways: {
        /** As in `gateway:advertisements`. */
        gatewayId: string;
        connect: boolean;
        /** How many more connections it can open now, if known. */
        freeSlots?: number;
        /** How many it can have at the same time, if known. */
        slotLimit?: number;
    }[];
}

/** Answer of `gateway:announce`. A new `epoch` means that the gateway restarted and knows no connections. */
export type GatewayAnnounceAnswer =
    | { ok: true; protocol: string; epoch: number }
    | { error: string; code: 'INVALID_PAYLOAD' | 'UNSUPPORTED_PROTOCOL' };

// ---- GATT proxy -------------------------------------------------------------
// Binary values travel as HEX strings, UUIDs in short/normalized form ("fff1").

/** Read-only status of a device on the local BlueZ controller. */
export interface GattBondingStatusPayload {
    address: string;
}
export type GattBondingStatusAnswer = { ok: true; paired: boolean; bonded: boolean } | { error: string; code: string };

/** Explicit targeted request for a persistent local BlueZ bond. */
export interface GattBondPayload {
    address: string;
    confirm: true;
    name?: string;
    allowTemporaryPairable?: boolean;
}
export type GattBondAnswer =
    | { ok: true; paired: true; bonded: true; newlyBonded: boolean }
    | { error: string; code: string };

/** Payload of `gattConnect`. The device must advertise within `discoverTimeoutMs`. */
export interface GattConnectPayload {
    /** MAC of the device, e.g. "c0:d6:3c:58:19:ba". */
    address: string;
    /** How long to wait for an advertisement of the device (default 15000, max 60000). */
    discoverTimeoutMs?: number;
    /** How long to wait for the link (default 15000, max 60000). */
    connectTimeoutMs?: number;
    /**
     * ATT MTU to request (23…517, default 256). The link gets the smaller of
     * this and the device's MTU; `mtu` of the answer reports it.
     */
    mtu?: number;
    /**
     * Who connects: "local" (the gateway's own controller) or the id of a
     * remote radio or of a receiver of another adapter ("esphome.0:proxy-og").
     * Without it the gateway keeps to its own controller where that heard the
     * device in the last 30 s, unless one of them heard it at least 10 dB
     * louder, and takes the loudest one where it did not.
     */
    radio?: string;
    /**
     * The connection needs `gattWriteAndSubscribe`: remote radios whose app
     * does not offer it are passed over (refused if named in `radio`).
     */
    writeAndSubscribe?: boolean;
}

export interface GattCharacteristicInfo {
    serviceUuid: string;
    uuid: string;
    /** noble properties, e.g. ["read", "write", "notify"]. */
    properties: string[];
}

/** Answer of `gattConnect`. */
export interface GattConnectResult {
    connectionId: string;
    address: string;
    /** Who connected, as in `BlePacket.radio`. */
    radio?: string;
    characteristics: GattCharacteristicInfo[];
    /**
     * Negotiated ATT MTU of the link. A write command (`withoutResponse`) carries
     * at most `mtu - 3` bytes; longer write requests are sent as long writes.
     */
    mtu: number;
}

/** Payload of `gattSubscribe`, `gattUnsubscribe`, `gattRead`, `gattDescriptors`. */
export interface GattCharPayload {
    connectionId: string;
    /** Characteristic UUID, short or long form. */
    characteristic: string;
    /** Service UUID — only needed when the characteristic UUID exists in several services. */
    service?: string;
}

/** Payload of `gattSubscribe`. */
export interface GattSubscribePayload extends GattCharPayload {
    /**
     * Only listen: forward notifications without writing the CCCD. For devices
     * that notify without a Client Characteristic Configuration descriptor.
     */
    passive?: boolean;
}

/** Payload of `gattReadDescriptor`. */
export interface GattDescriptorPayload extends GattCharPayload {
    /** Descriptor UUID, short or long form, e.g. "2902". */
    descriptor: string;
}

/** Payload of `gattWriteDescriptor`. */
export interface GattDescriptorWritePayload extends GattDescriptorPayload {
    /** HEX string. */
    data: string;
}

/** Payload of `gattWrite`. */
export interface GattWritePayload extends GattCharPayload {
    /** HEX string. */
    data: string;
    /** Write command (no response) instead of write request. */
    withoutResponse?: boolean;
}

/**
 * Payload of `gattWriteAndSubscribe`: write to `characteristic`, wait for the
 * write response, then enable notifications or indications on
 * `subscribeCharacteristic` - as one operation next to the radio, with no way
 * over the message bus in between. Handshakes such as Matter's BTP need that.
 */
export interface GattWriteAndSubscribePayload extends GattWritePayload {
    /** Characteristic to subscribe to, short or long form. */
    subscribeCharacteristic: string;
    /** Its service - only needed when the UUID exists in several services. */
    subscribeService?: string;
}

/** Payload of `gattDisconnect`. */
export interface GattDisconnectPayload {
    connectionId: string;
}

/** Pushed to the owner on every notification: `sendTo(owner, 'gattNotify', …)`. */
export interface GattNotifyMessage {
    connectionId: string;
    service: string;
    characteristic: string;
    /** HEX string. */
    data: string;
}

/** Pushed to the owner when the link drops without a `gattDisconnect`. */
export interface GattDisconnectedMessage {
    connectionId: string;
    address: string;
    reason: string;
}

/** One open GATT connection, as listed by `getStatus`. */
export interface GattConnectionInfo {
    connectionId: string;
    owner: string;
    address: string;
    since: number;
    /** Who holds it, as in `BlePacket.radio`. */
    radio?: string;
}

/** Info about the active HCI controller, returned on subscribe/getStatus. */
export interface ControllerInfo {
    hciId: number;
    powerState: string;
    scanning: boolean;
}

/** A subscription as held by the gateway. */
export interface Subscription {
    /** Subscriber instance id, e.g. "wattcycle.0" (derived from message `from`). */
    subscriberId: string;
    subscriptionId: string;
    filter: BleFilter;
    minIntervalMs: number;
    /** Last delivery timestamp per lowercased address and manufacturer company id, for throttling. */
    lastSent: Map<string, number>;
}
