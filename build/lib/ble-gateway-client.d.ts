export interface BleGatewayFilter {
    macs?: string[];
    serviceUuids?: string[];
    namePrefixes?: string[];
    manufacturerId?: number;
}
/** Advertisement packet handed to your callback. Binary fields are Buffers. */
export interface BleGatewayPacket {
    subscriptionId: string;
    address: string;
    addressType: string;
    rssi: number;
    ts: number;
    /**
     * Who heard it: "local" (the gateway's own controller), the id of a remote radio, or
     * "<instance>:<gatewayId>" for a receiver of another adapter, e.g. "esphome.0:proxy-og".
     */
    radio?: string;
    /** All radios that recently heard the device, strongest first. A packet several of them heard is delivered once. */
    receivers?: {
        radio: string;
        rssi: number;
        ts: number;
    }[];
    /** Whether the device accepts connections (advertising type). */
    connectable?: boolean;
    localName?: string;
    txPowerLevel?: number;
    serviceUuids?: string[];
    /** An advertisement with several manufacturer data blocks arrives as one packet per block. */
    manufacturerData?: Buffer;
    serviceData?: {
        uuid: string;
        data: Buffer;
    }[];
}
type PacketHandler = (packet: BleGatewayPacket) => void;
/** A characteristic of a connected device. UUIDs are lowercase, short form where possible ("fff1"). */
export interface BleGattCharacteristic {
    serviceUuid: string;
    uuid: string;
    /** e.g. ["read", "write", "writeWithoutResponse", "notify"] */
    properties: string[];
}
export interface BleGattConnectOptions {
    /** How long the device may take to show up in the scan (default 15000 ms). */
    discoverTimeoutMs?: number;
    /** How long the link may take to come up (default 15000 ms). */
    connectTimeoutMs?: number;
    /**
     * ATT MTU to request (23…517). The gateway's default is 256. The link gets the
     * smaller of this and the device's MTU, see `BleGattConnection.mtu`.
     */
    mtu?: number;
    /**
     * Who connects (gateway 0.3.0): "local" for the gateway's own controller or the id of a
     * remote radio. Without it the gateway keeps to its own controller where that hears the
     * device, unless a radio hears it 10 dB louder, and takes a radio where it does not.
     */
    radio?: string;
    /** The connection needs `writeAndSubscribe()`: radios whose app does not offer it are passed over (gateway 0.4.0). */
    writeAndSubscribe?: boolean;
}
/** Read-only BlueZ status of the exact device on the gateway's local controller. */
export interface BleGattBondingStatus {
    ok: true;
    paired: boolean;
    bonded: boolean;
}
/** An explicitly confirmed, local-device pairing request. No automatic pairing or retry. */
export interface BleGattBondOptions {
    /** Must be explicitly provided by the caller for this exact device. */
    confirm: true;
    /** Optional exact local name from the recent matching advertisement. */
    name?: string;
    /** Permit a bounded temporary pairing window only when explicitly true. */
    allowTemporaryPairable?: boolean;
}
/** A persistent bond was verified. Local access may remain busy until external BlueZ activity ends. */
export interface BleGattBondResult extends BleGattBondingStatus {
    paired: true;
    bonded: true;
    newlyBonded: boolean;
}
export interface BleGattSubscribeOptions {
    /** Service UUID — only needed when the characteristic UUID exists in several services. */
    service?: string;
    /** Only listen, without writing the CCCD (devices that notify without one). */
    passive?: boolean;
}
interface AdapterLike {
    log: {
        info(m: string): void;
        warn(m: string): void;
        error(m: string): void;
        debug(m: string): void;
    };
    sendTo(instance: string, command: string, message: unknown, callback?: (result: unknown) => void, options?: {
        timeout?: number;
    }): void;
    subscribeForeignStatesAsync(pattern: string): Promise<void>;
    unsubscribeForeignStatesAsync(pattern: string): Promise<void>;
    getForeignStateAsync(id: string): Promise<{
        val: unknown;
    } | null | undefined>;
    setTimeout: (callback: () => void, ms: number) => ioBroker.Timeout | undefined;
    clearTimeout: (timer: ioBroker.Timeout | undefined) => void;
}
/** Rejection of `request()` when the gateway did not answer in time. */
export declare class BleGatewayTimeoutError extends Error {
}
/** A gateway error carrying its original machine-readable API code. */
export declare class BleGatewayRequestError extends Error {
    readonly code: string;
    constructor(message: string, code: string);
}
/** An open GATT connection held by the gateway on behalf of this adapter. */
export declare class BleGattConnection {
    readonly id: string;
    readonly address: string;
    readonly characteristics: BleGattCharacteristic[];
    /**
     * Negotiated ATT MTU of the link. A write without response carries at most
     * `mtu - 3` bytes. 23 if the gateway is older than 0.2.0 and did not report it.
     */
    readonly mtu: number;
    /** Who connected: "local" (the gateway's own controller) or the id of a remote radio. */
    readonly radio: string;
    private readonly client;
    private readonly notifyHandlers;
    private readonly disconnectHandlers;
    private closed;
    constructor(client: BleGatewayClient, id: string, address: string, characteristics: BleGattCharacteristic[], mtu?: number, radio?: string);
    isOpen(): boolean;
    /** Find a characteristic by UUID (short or long form). */
    findCharacteristic(uuid: string): BleGattCharacteristic | undefined;
    /**
     * Enable notifications; `onData` receives every notified value. The third
     * argument is the service UUID or `{ service, passive }`.
     */
    subscribe(characteristic: string, onData: (data: Buffer) => void, options?: string | BleGattSubscribeOptions): Promise<void>;
    unsubscribe(characteristic: string, service?: string): Promise<void>;
    /** Write a value. `withoutResponse` = write command instead of write request. */
    write(characteristic: string, data: Buffer, withoutResponse?: boolean, service?: string): Promise<void>;
    /**
     * Write a value (write request) and, as soon as the device confirmed it, enable
     * notifications of another characteristic - in one step on the gateway, with no way
     * over the message bus in between (gateway 0.4.0). For handshakes whose answer comes
     * as a notification, such as Matter's BTP. `onData` is in place before anything is
     * sent, so it can be called before this resolves.
     */
    writeAndSubscribe(characteristic: string, data: Buffer, subscribeCharacteristic: string, onData: (data: Buffer) => void, options?: {
        service?: string;
        subscribeService?: string;
        withoutResponse?: boolean;
    }): Promise<void>;
    read(characteristic: string, service?: string): Promise<Buffer>;
    /** UUIDs of the descriptors of a characteristic (gateway ≥ 0.2.0). */
    descriptors(characteristic: string, service?: string): Promise<string[]>;
    /** Read a descriptor, e.g. "2901" (gateway ≥ 0.2.0). */
    readDescriptor(characteristic: string, descriptor: string, service?: string): Promise<Buffer>;
    /** Write a descriptor (gateway ≥ 0.2.0). */
    writeDescriptor(characteristic: string, descriptor: string, data: Buffer, service?: string): Promise<void>;
    /** Close the link. Safe to call twice or after the link dropped. */
    disconnect(): Promise<void>;
    /** Called when the link drops without disconnect() (device gone, gateway restarted, ...). */
    onDisconnect(cb: (reason: string) => void): void;
    dispatchNotify(characteristic: string, service: string, data: Buffer): void;
    dispatchDisconnect(reason: string): void;
    private key;
}
export declare class BleGatewayClient {
    private readonly adapter;
    private readonly gateway;
    private readonly aliveId;
    private readonly onConnectionChange?;
    private readonly entries;
    private readonly gattConnections;
    private readonly pending;
    private readonly droppedAt;
    private readonly latestSubscribe;
    private subscribeRequests;
    private flushTimer;
    private watching;
    private aliveKnown;
    private gatewayAlive;
    private connected;
    private destroyed;
    /**
     * @param adapter your adapter instance (`this`)
     * @param gatewayInstance gateway instance id, default "ble-gateway.0"
     * @param onConnectionChange optional, called with true once the gateway acknowledged a subscription
     *     and with false when the gateway stops or a subscription fails
     */
    constructor(adapter: AdapterLike, gatewayInstance?: string, onConnectionChange?: (connected: boolean) => void);
    /** True while the gateway instance is running (its `alive` state is true). */
    isGatewayAlive(): boolean;
    /**
     * Watch the gateway without subscribing to anything (`handleStateChange()` keeps
     * `isGatewayAlive()` up to date from then on). Resolves with whether it is running.
     */
    watch(): Promise<boolean>;
    /**
     * Register (or replace) a subscription and start receiving packets.
     * If the gateway is not running, the subscription is sent as soon as it starts.
     * Re-subscribes automatically if the gateway restarts.
     */
    subscribe(subscriptionId: string, filter: BleGatewayFilter, onPacket: PacketHandler, minIntervalMs?: number): Promise<void>;
    /** Remove one subscription (or all when no id is given). */
    unsubscribe(subscriptionId?: string): Promise<void>;
    /**
     * Open a GATT connection to a device through the gateway. The device must
     * advertise within `discoverTimeoutMs`. Always call `disconnect()` when done.
     */
    gattConnect(address: string, opts?: BleGattConnectOptions): Promise<BleGattConnection>;
    /** Query persistent bonding status without scanning or changing settings. Older gateways reject as unavailable. */
    gattBondingStatus(address: string): Promise<BleGattBondingStatus>;
    /**
     * Request persistent bonding of an exact, recently advertised local device.
     * Requires explicit confirmation by the caller. The gateway independently verifies authorization,
     * recent local discovery evidence, controller availability and the persistent bond. A timeout does
     * not establish success; this method never retries a state-changing request automatically.
     *
     * @param address The exact advertised Bluetooth address.
     * @param options Explicit confirmation and optional scoped pairing permissions.
     */
    gattBond(address: string, options: BleGattBondOptions): Promise<BleGattBondResult>;
    private assertBondingAvailable;
    /** Check only the new bonding API capabilities, never the existing GATT methods. */
    private requireBondingFeature;
    /**
     * Send a command to the gateway and wait for its answer. Rejects if the
     * gateway answers `{ error }` or does not answer within `timeoutMs`.
     */
    request<T = Record<string, unknown>>(command: string, message: unknown, timeoutMs?: number): Promise<T>;
    forget(connectionId: string): void;
    /** Call from your adapter's `message` handler. Returns true if the message was for this helper. */
    handleMessage(obj: ioBroker.Message | undefined): boolean;
    /**
     * Call from your adapter's `stateChange` handler. Watches the gateway's `alive` state:
     * the gateway forgets all subscriptions and GATT connections when it restarts, so
     * subscriptions are sent again as soon as it is back and open connections are
     * reported via `onDisconnect`.
     */
    handleStateChange(id: string, state: ioBroker.State | null | undefined): void;
    /** Unsubscribe everything, close all GATT connections and stop watching the gateway. Call from onUnload. */
    destroy(): Promise<void>;
    private ensureWatching;
    private setConnected;
    private clearFlushTimer;
    /** Send the given subscriptions after `delayMs` (joins an already scheduled send). */
    private queueSubscribe;
    private sendSubscribe;
    /** Tells the gateway to drop a subscription this client removed. */
    private drop;
    private droppedRecently;
    private logInvalid;
    private send;
    private decode;
}
export {};
