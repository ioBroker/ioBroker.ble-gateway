// Shared types for the ble-gateway adapter and its subscriber clients.

/** Adapter instance configuration (admin/jsonConfig.json + io-package.json native). */
export interface BleGatewayAdapterConfig {
    /**
     * HCI device selector. Either a controller MAC (BD_ADDR, e.g. "AA:BB:CC:DD:EE:FF") —
     * stable across reboots — or a numeric hciX index for legacy configs.
     */
    hciDevice: number | string;
    /** Duration (ms) of the one-shot diagnostic scan triggered from the admin UI. */
    scanDurationMs: number | string;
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
    /** Whether the device accepts connections (advertising type). */
    connectable?: boolean;
    localName?: string;
    txPowerLevel?: number;
    serviceUuids?: string[];
    /** HEX string of the raw manufacturer data, or undefined if none. */
    manufacturerData?: string;
    /** Service data entries, each `data` field is a HEX string. */
    serviceData?: { uuid: string; data: string }[];
}

/** Payload of a `subscribe` message (subscriber → gateway). */
export interface SubscribePayload {
    /** Unique id per subscriber. Re-using an id replaces the previous subscription. */
    subscriptionId: string;
    filter: BleFilter;
    /** Minimum delay (ms) between two packets for the same address on this subscription. 0 = deliver all. */
    minIntervalMs?: number;
}

/** Payload of an `unsubscribe` message. Omitting subscriptionId removes all of the sender's subscriptions. */
export interface UnsubscribePayload {
    subscriptionId?: string;
}

// ---- GATT proxy -------------------------------------------------------------
// Binary values travel as HEX strings, UUIDs in short/normalized form ("fff1").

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
    /** Last delivery timestamp per lowercased address, for throttling. */
    lastSent: Map<string, number>;
}
