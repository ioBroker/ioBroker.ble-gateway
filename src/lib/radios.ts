// Remote radios: apps that scan for BLE advertisements themselves and hand them
// to the gateway - ioBroker.visu on an Android tablet, for instance - through
// the socket of the web adapter they are logged in to. No port of its own, no
// login of its own: the web adapter has already checked the user.
//
//   register        app → socket `clientSubscribe('ble-gateway.0', 'radio', hello)`
//                   → js-controller → the adapter's `uiClientSubscribe({ clientId, message })`
//                   ← { accepted: true, heartbeat, token, radioId }
//   renew           the same call every third of the heartbeat. js-controller answers it
//                   itself, with no result (the socket hands the client the bare string
//                   "clientSubscribe"), and only restarts its heartbeat timer: the token
//                   comes with the first registration and nothing else
//   advertisements  app → sendTo('ble-gateway.0', 'radio:advertisements', { token, items })
//                   ← { ok: true, accepted, rejected } or { error, code }
//   gateway → app   `sendToUI({ clientId, data: { op, … } })`, which the web adapter hands
//                   as `im('radio', 'system.adapter.ble-gateway.0', data)` only to the socket
//                   that subscribed to exactly this instance and type
//   end             `uiClientUnsubscribe({ clientId, reason })`: the socket closed
//                   ("disconnect"), the app unsubscribed ("client"), a push found nobody
//                   ("clientSubscribeError") or a heartbeat passed without a renewal
//                   ("timeout")
//
// Every app arrives as `web.N`, so the token handed out with the registration
// says which radio a message is from. The same radio id from another client
// replaces the old registration (the app reconnected) and gets a new token.

import { createHash, randomBytes } from 'node:crypto';
import { parseAdvertisementData } from './ad-parser';
import type { Advertisement } from './scanner';

/** Type of the `clientSubscribe` of a radio, and of the messages pushed to it. */
export const RADIO_MESSAGE_TYPE = 'radio';
/** Advertisements of a radio (radio → gateway). */
export const RADIO_ADVERTISEMENTS = 'radio:advertisements';
/** The answer of a radio to a GATT command (radio → gateway). */
export const RADIO_RESULT = 'radio:result';
/** A notification or indication a radio received (radio → gateway). */
export const RADIO_NOTIFY = 'radio:notify';
/** A GATT link of a radio dropped (radio → gateway). */
export const RADIO_DISCONNECTED = 'radio:disconnected';
/** GATT connections a radio offers when it names none. */
export const DEFAULT_RADIO_CONNECTIONS = 4;
/** The name of the gateway's own controller in `BlePacket.radio`. */
export const LOCAL_RADIO = 'local';
/** js-controller drops a radio that did not renew its registration for this long; it renews every third. */
export const RADIO_HEARTBEAT_MS = 60000;
/** At most this many advertisements in one message. */
export const MAX_RADIO_ITEMS = 500;

/** Extended advertisements can be up to 1650 bytes long. */
const MAX_DATA_LENGTH = 1650;
const RADIO_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
/** The key an app makes once and keeps: what a GATT approval is bound to. */
const RADIO_KEY_RE = /^[A-Za-z0-9_-]{16,128}$/;
const MAC_RE = /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/;
/** Canonical base64: groups of four characters, padded. */
const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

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

function text(value: unknown, max: number): string {
    return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

/** The web adapter instance of a message `from`, e.g. "system.adapter.web.0" → "web.0". */
export function instanceOf(from: string | undefined): string {
    const s = String(from || '');
    return s.startsWith('system.adapter.') ? s.slice('system.adapter.'.length) : s;
}

/**
 * What a `hello` or a `gateway:announce` offers.
 *
 * @param h the message
 * @param gatt whether the sender may connect devices at all
 */
export function parseGattOffer(h: Record<string, unknown>, gatt = h.gatt === true): GattOffer {
    const max = Number(h.maxConnections);
    return {
        gatt,
        maxConnections: Number.isInteger(max) && max > 0 ? Math.min(max, 16) : DEFAULT_RADIO_CONNECTIONS,
        writeAndSubscribe: gatt && h.writeAndSubscribe === true,
    };
}

export class RadioRegistry {
    private readonly radios = new Map<string, RemoteRadio>();

    public get size(): number {
        return this.radios.size;
    }

    /**
     * Registers a radio, or renews its registration.
     *
     * @param via the web adapter instance, e.g. "web.0"
     * @param clientId js-controller's id of the subscription
     * @param hello what the app sent with `clientSubscribe`
     * @param now the current time
     */
    public register(via: string, clientId: string, hello: unknown, now = Date.now()): RadioRegistration | RadioError {
        const h = (hello && typeof hello === 'object' ? hello : {}) as Record<string, unknown>;
        const id = typeof h.id === 'string' ? h.id.trim() : '';
        if (!RADIO_ID_RE.test(id) || id === LOCAL_RADIO) {
            return {
                error: '"id" must consist of 1 to 64 letters, digits, "_" or "-" and must not be "local"',
                code: 'INVALID_PAYLOAD',
            };
        }
        if (!via || !clientId) {
            return { error: 'Registration without socket', code: 'INVALID_PAYLOAD' };
        }
        const name = text(h.name, 64) || id;
        const device = text(h.device, 128);
        const app = text(h.app, 64);
        const keyHash = typeof h.key === 'string' && RADIO_KEY_RE.test(h.key) ? hashKey(h.key) : '';
        const offer = parseGattOffer(h, h.gatt === true && !!keyHash);
        const existing = this.radios.get(id);
        if (existing && existing.clientId === clientId) {
            existing.lastSeen = now;
            existing.name = name;
            existing.device = device;
            existing.app = app;
            existing.keyHash = keyHash;
            Object.assign(existing, offer);
            return { radio: existing, isNew: false };
        }
        const radio: RemoteRadio = {
            id,
            name,
            device,
            app,
            via,
            clientId,
            token: randomBytes(16).toString('hex'),
            since: now,
            lastSeen: now,
            advertisements: 0,
            keyHash,
            ...offer,
        };
        this.radios.set(id, radio);
        return existing ? { radio, isNew: false, replaced: existing } : { radio, isNew: true };
    }

    public get(id: string): RemoteRadio | undefined {
        return this.radios.get(id);
    }

    /** The radio a token was handed to. */
    public byToken(token: unknown): RemoteRadio | undefined {
        if (typeof token !== 'string' || !token) {
            return undefined;
        }
        for (const radio of this.radios.values()) {
            if (radio.token === token) {
                return radio;
            }
        }
        return undefined;
    }

    /**
     * Removes the radio of a subscription that ended. A radio that registered
     * again through another client since is not touched.
     *
     * @param clientId js-controller's id of the subscription
     */
    public removeClient(clientId: string): RemoteRadio | undefined {
        for (const [id, radio] of this.radios) {
            if (radio.clientId === clientId) {
                this.radios.delete(id);
                return radio;
            }
        }
        return undefined;
    }

    /** Removes all radios (the gateway stops). */
    public clear(): RemoteRadio[] {
        const all = [...this.radios.values()];
        this.radios.clear();
        return all;
    }

    public list(): RemoteRadio[] {
        return [...this.radios.values()];
    }

    public info(): RadioInfo[] {
        return this.list().map(r => ({
            id: r.id,
            name: r.name,
            device: r.device,
            app: r.app,
            via: r.via,
            since: r.since,
            lastSeen: r.lastSeen,
            advertisements: r.advertisements,
            gatt: r.gatt,
            writeAndSubscribe: r.writeAndSubscribe,
        }));
    }
}

/**
 * A MAC address in lower case with colons; "-" and no separators are accepted as well.
 *
 * @param address the address as sent
 */
export function normalizeAddress(address: unknown): string | undefined {
    if (typeof address !== 'string') {
        return undefined;
    }
    let ret = address.trim().toLowerCase().replace(/-/g, ':');
    if (/^[0-9a-f]{12}$/.test(ret)) {
        ret = ret.match(/.{2}/g)!.join(':');
    }
    return MAC_RE.test(ret) ? ret : undefined;
}

/**
 * Decodes base64 strictly: Buffer.from() alone turns invalid input into a wrong value without complaint.
 *
 * @param value the encoded value
 */
export function decodeBase64(value: unknown): Buffer | undefined {
    if (typeof value !== 'string' || value.length > Math.ceil(MAX_DATA_LENGTH / 3) * 4 || !BASE64_RE.test(value)) {
        return undefined;
    }
    return Buffer.from(value, 'base64');
}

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
export function parseRadioAdvertisements(payload: unknown): ParsedRadioAdvertisements | RadioError {
    if (payload == null || typeof payload !== 'object') {
        return { error: 'The message must be an object', code: 'INVALID_PAYLOAD' };
    }
    const { token, items } = payload as Record<string, unknown>;
    if (typeof token !== 'string' || !token) {
        return { error: '"token" is missing - register first', code: 'UNREGISTERED' };
    }
    const parsed = parseItems(items);
    return 'error' in parsed ? parsed : { token, ...parsed };
}

/**
 * Validates the advertisements a remote radio or a supplier (see suppliers.ts) sends.
 *
 * @param items the `items` as received
 */
export function parseItems(items: unknown): Omit<ParsedRadioAdvertisements, 'token'> | InvalidPayload {
    if (!Array.isArray(items)) {
        return { error: '"items" must be an array', code: 'INVALID_PAYLOAD' };
    }
    if (items.length > MAX_RADIO_ITEMS) {
        return {
            error: `"items" must not contain more than ${MAX_RADIO_ITEMS} advertisements`,
            code: 'INVALID_PAYLOAD',
        };
    }
    const advertisements: Advertisement[] = [];
    let rejected = 0;
    for (const item of items) {
        const adv = parseItem(item);
        if (adv) {
            advertisements.push(adv);
        } else {
            rejected++;
        }
    }
    return { advertisements, rejected };
}

function parseItem(item: unknown): Advertisement | undefined {
    if (item == null || typeof item !== 'object') {
        return undefined;
    }
    const { address, addressType, rssi, data, connectable } = item as Record<string, unknown>;
    const normalized = normalizeAddress(address);
    if (!normalized || typeof rssi !== 'number' || !Number.isFinite(rssi)) {
        return undefined;
    }
    const raw = decodeBase64(data);
    if (!raw) {
        return undefined;
    }
    const adv: Advertisement = {
        address: normalized,
        addressType: addressType === 'public' || addressType === 'random' ? addressType : 'unknown',
        rssi: Math.round(rssi),
        ...parseAdvertisementData(raw),
    };
    if (typeof connectable === 'boolean') {
        adv.connectable = connectable;
    }
    return adv;
}

/** A radio is a candidate for gattConnect if it heard the device this recently. */
export const RADIO_HEARD_MS = 30000;

/**
 * How much louder (dB) a remote radio has to hear a device than the own
 * controller before it connects it: a tablet is the less dependable link
 * (Wi-Fi, sleep, app updates), so devices the host reaches stay on the host.
 */
export const RADIO_PREFERENCE_DB = 10;

/** What a radio heard of a device: signal and time. */
export interface HeardEntry {
    rssi: number;
    ts: number;
}

/** The choice for a gattConnect without `radio`. */
export type RadioChoice =
    /** Connect through this one ("local" or a radio id). */
    | { radio: string }
    /** Nobody that may connect heard it: the own controller looks for it itself, or a radio is awaited. */
    | { radio: undefined; refusals: string[] };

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
export function chooseRadio(
    heard: Map<string, HeardEntry> | undefined,
    now: number,
    hasLocal: boolean,
    refusal: (radio: string) => string | undefined,
): RadioChoice {
    const limit = now - RADIO_HEARD_MS;
    let local: HeardEntry | undefined;
    let best: { radio: string; rssi: number } | undefined;
    const refusals: string[] = [];
    for (const [radio, entry] of heard || []) {
        if (entry.ts < limit) {
            continue;
        }
        if (radio === LOCAL_RADIO) {
            if (hasLocal) {
                local = entry;
            }
            continue;
        }
        const why = refusal(radio);
        if (why) {
            refusals.push(why);
        } else if (!best || entry.rssi > best.rssi) {
            best = { radio, rssi: entry.rssi };
        }
    }
    if (local) {
        return best && best.rssi >= local.rssi + RADIO_PREFERENCE_DB ? { radio: best.radio } : { radio: LOCAL_RADIO };
    }
    return best ? { radio: best.radio } : { radio: undefined, refusals };
}

/**
 * SHA-256 of a radio's key, hex.
 *
 * @param key the key as the app sent it
 */
export function hashKey(key: string): string {
    return createHash('sha256').update(key, 'utf8').digest('hex');
}
