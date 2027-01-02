import type { Advertisement } from './scanner';
/** Type of the `clientSubscribe` of a radio, and of the messages pushed to it. */
export declare const RADIO_MESSAGE_TYPE = "radio";
/** Advertisements of a radio (radio → gateway). */
export declare const RADIO_ADVERTISEMENTS = "radio:advertisements";
/** The answer of a radio to a GATT command (radio → gateway). */
export declare const RADIO_RESULT = "radio:result";
/** A notification or indication a radio received (radio → gateway). */
export declare const RADIO_NOTIFY = "radio:notify";
/** A GATT link of a radio dropped (radio → gateway). */
export declare const RADIO_DISCONNECTED = "radio:disconnected";
/** GATT connections a radio offers when it names none. */
export declare const DEFAULT_RADIO_CONNECTIONS = 4;
/** The name of the gateway's own controller in `BlePacket.radio`. */
export declare const LOCAL_RADIO = "local";
/** js-controller drops a radio that did not renew its registration for this long; it renews every third. */
export declare const RADIO_HEARTBEAT_MS = 60000;
/** At most this many advertisements in one message. */
export declare const MAX_RADIO_ITEMS = 500;
/** What a radio, or a gateway of another adapter, can do as a GATT client. */
export interface GattOffer {
    /** It connects devices. */
    gatt: boolean;
    maxConnections: number;
    /** It writes and subscribes in one operation. */
    writeAndSubscribe: boolean;
}
/** What an app says about itself when it registers. */
export interface RadioHello {
    /** Stable id of the device, 1 to 64 letters, digits, "_" or "-" (not "local"). */
    id: string;
    /** Name to show, e.g. "Tablet Küche". */
    name?: string;
    /** Model, e.g. "samsung SM-X356B". */
    device?: string;
    /** App and version, e.g. "ioBroker.visu 3.2.0". */
    app?: string;
    /**
     * A secret the app made once and keeps (16 to 128 letters, digits, "_" or "-"). The gateway
     * keeps its hash with the radio and withdraws the GATT approval when the same id comes with
     * another key - the id alone is no secret. Without a key the radio cannot connect devices.
     */
    key?: string;
    /** Whether the radio connects devices (the user allowed it in the app). */
    gatt?: boolean;
    /** How many GATT connections the radio holds at once (default 4). */
    maxConnections?: number;
    /** The app knows the operation `writeAndSubscribe` (see radio-gatt.ts); Matter devices need it. */
    writeAndSubscribe?: boolean;
}
/** A registered radio. */
export interface RemoteRadio extends GattOffer {
    id: string;
    name: string;
    device: string;
    app: string;
    /** The web adapter instance its socket belongs to, e.g. "web.0". */
    via: string;
    /** js-controller's id of the subscription (socket, web instance and type). */
    clientId: string;
    token: string;
    since: number;
    /** Registration or last advertisements. */
    lastSeen: number;
    /** Advertisements received since the registration. */
    advertisements: number;
    /** SHA-256 of its key, hex; empty without one. */
    keyHash: string;
}
/** A radio as `getStatus` lists it - without its token. */
export interface RadioInfo {
    id: string;
    name: string;
    device: string;
    app: string;
    via: string;
    since: number;
    lastSeen: number;
    advertisements: number;
    gatt: boolean;
    writeAndSubscribe: boolean;
}
export interface RadioRegistration {
    radio: RemoteRadio;
    /** First registration of this radio (not a renewal from the same socket). */
    isNew: boolean;
    /** The registration of the same radio from another socket that this one replaced. */
    replaced?: RemoteRadio;
}
export interface ParsedRadioAdvertisements {
    token: string;
    advertisements: Advertisement[];
    /** Items skipped because they were invalid. */
    rejected: number;
}
/** A message that was refused as a whole. */
export interface InvalidPayload {
    error: string;
    code: 'INVALID_PAYLOAD';
}
export interface RadioError {
    error: string;
    code: 'INVALID_PAYLOAD' | 'UNREGISTERED';
}
/** The web adapter instance of a message `from`, e.g. "system.adapter.web.0" → "web.0". */
export declare function instanceOf(from: string | undefined): string;
/**
 * What a `hello` or a `gateway:announce` offers.
 *
 * @param h the message
 * @param gatt whether the sender may connect devices at all
 */
export declare function parseGattOffer(h: Record<string, unknown>, gatt?: boolean): GattOffer;
export declare class RadioRegistry {
    private readonly radios;
    get size(): number;
    /**
     * Registers a radio, or renews its registration.
     *
     * @param via the web adapter instance, e.g. "web.0"
     * @param clientId js-controller's id of the subscription
     * @param hello what the app sent with `clientSubscribe`
     * @param now the current time
     */
    register(via: string, clientId: string, hello: unknown, now?: number): RadioRegistration | RadioError;
    get(id: string): RemoteRadio | undefined;
    /** The radio a token was handed to. */
    byToken(token: unknown): RemoteRadio | undefined;
    /**
     * Removes the radio of a subscription that ended. A radio that registered
     * again through another client since is not touched.
     *
     * @param clientId js-controller's id of the subscription
     */
    removeClient(clientId: string): RemoteRadio | undefined;
    /** Removes all radios (the gateway stops). */
    clear(): RemoteRadio[];
    list(): RemoteRadio[];
    info(): RadioInfo[];
}
/**
 * A MAC address in lower case with colons; "-" and no separators are accepted as well.
 *
 * @param address the address as sent
 */
export declare function normalizeAddress(address: unknown): string | undefined;
/**
 * Decodes base64 strictly: Buffer.from() alone turns invalid input into a wrong value without complaint.
 *
 * @param value the encoded value
 */
export declare function decodeBase64(value: unknown): Buffer | undefined;
/**
 * Validates a `radio:advertisements` message and converts its items into the
 * advertisements the scanner delivers. Invalid items are counted and skipped;
 * an invalid message as a whole is an error.
 *
 * An item: `{ address, rssi, addressType?, connectable?, data }`, `data` the raw
 * AD structures in base64 (advertisement and scan response concatenated) - the
 * item of ioBroker.ble's `gateway:advertisements`, so one sender serves both.
 *
 * @param payload the message as received
 */
export declare function parseRadioAdvertisements(payload: unknown): ParsedRadioAdvertisements | RadioError;
/**
 * Validates the advertisements a remote radio or a supplier (see suppliers.ts) sends.
 *
 * @param items the `items` as received
 */
export declare function parseItems(items: unknown): Omit<ParsedRadioAdvertisements, 'token'> | InvalidPayload;
/** A radio is a candidate for gattConnect if it heard the device this recently. */
export declare const RADIO_HEARD_MS = 30000;
/**
 * How much louder (dB) a remote radio has to hear a device than the own
 * controller before it connects it: a tablet is the less dependable link
 * (Wi-Fi, sleep, app updates), so devices the host reaches stay on the host.
 */
export declare const RADIO_PREFERENCE_DB = 10;
/** What a radio heard of a device: signal and time. */
export interface HeardEntry {
    rssi: number;
    ts: number;
}
/** The choice for a gattConnect without `radio`. */
export type RadioChoice = 
/** Connect through this one ("local" or a radio id). */
{
    radio: string;
}
/** Nobody that may connect heard it: the own controller looks for it itself, or a radio is awaited. */
 | {
    radio: undefined;
    refusals: string[];
};
/**
 * Which radio connects a device, from who heard it in the last {@link RADIO_HEARD_MS}:
 * the own controller if it heard it, unless an allowed radio heard it at least
 * {@link RADIO_PREFERENCE_DB} louder; a radio that heard it if the own
 * controller did not (the loudest); else nobody yet.
 *
 * @param heard who heard the device, by radio ("local" for the own controller)
 * @param now the current time
 * @param hasLocal whether the gateway has a controller of its own
 * @param refusal why a radio may not connect devices, undefined if it may
 */
export declare function chooseRadio(heard: Map<string, HeardEntry> | undefined, now: number, hasLocal: boolean, refusal: (radio: string) => string | undefined): RadioChoice;
/**
 * SHA-256 of a radio's key, hex.
 *
 * @param key the key as the app sent it
 */
export declare function hashKey(key: string): string;
