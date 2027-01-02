// Suppliers: other adapters (ioBroker.esphome, ioBroker.shelly, ...) that
// receive BLE advertisements through hardware of their own and hand them to the
// gateway. The message is the one of ioBroker.ble2, the answer that of remote radios.
//
//   supplier → gateway  sendTo('ble-gateway.0', 'gateway:advertisements', { gatewayId, items })
//                       ← { ok: true, accepted, rejected } or { error, code: 'INVALID_PAYLOAD' }
//
// There is no registration: a supplier's gateway exists from its first message
// on. It is the sending instance and the gatewayId, "esphome.0:proxy-og" - that
// is also its name in `BlePacket.radio`. Ids of remote radios contain no ":", so
// the two never clash. Empty `items` only say "still here"; a gateway without a
// message for SUPPLIER_TIMEOUT_MS is offline, and so are all gateways of an
// instance that stops.
//
// A gateway that connects devices says so, with the fields of a remote radio's
// `hello`, and then works like one (see radio-gatt.ts):
//
//   supplier → gateway  'gateway:announce' { gatewayId, gatt, maxConnections?, freeConnections?, writeAndSubscribe? }
//                       ← { ok: true } or { error, code: 'INVALID_PAYLOAD' }

import { createHash } from 'node:crypto';
import { type GattOffer, type InvalidPayload, parseGattOffer, parseItems } from './radios';
import type { Advertisement } from './scanner';
import type { GatewayAdvertisementsAnswer, GatewayAnnounceAnswer } from '../types';

/** Advertisements of a supplier (supplier → gateway). */
export const GATEWAY_ADVERTISEMENTS = 'gateway:advertisements';
/** What a gateway can do as a GATT client (supplier → gateway). */
export const GATEWAY_ANNOUNCE = 'gateway:announce';
/** A GATT command (gateway → supplier). */
export const GATEWAY_GATT = 'gateway:gatt';
/** The answer to a GATT command (supplier → gateway). */
export const GATEWAY_RESULT = 'gateway:result';
/** A notification or indication (supplier → gateway). */
export const GATEWAY_NOTIFY = 'gateway:notify';
/** A GATT link dropped (supplier → gateway). */
export const GATEWAY_DISCONNECTED = 'gateway:disconnected';

/** A gateway that sent nothing for this long is offline. */
export const SUPPLIER_TIMEOUT_MS = 60000;
/** How often the gateways are checked for that. */
export const SUPPLIER_CHECK_MS = 5000;

const GATEWAY_ID_RE = /^[A-Za-z0-9_.-]{1,64}$/;

/** A valid `gateway:advertisements` message. */
export interface ParsedGatewayAdvertisements {
    /** The id within the sending instance, e.g. "proxy-og". */
    gatewayId: string;
    advertisements: Advertisement[];
    /** Items skipped because they were invalid. */
    rejected: number;
}

/** What a message of a supplier led to. */
export interface SupplierDelivery {
    /** The answer for the supplier. */
    response: GatewayAdvertisementsAnswer;
    /** The full id of the gateway, for `BlePacket.radio`. Missing if the message was refused. */
    id?: string;
    advertisements: Advertisement[];
    /** The gateway was offline or unknown before this message. */
    cameOnline: boolean;
}

/** What a `gateway:announce` led to. */
export interface SupplierAnnouncement {
    /** The answer for the supplier. */
    response: GatewayAnnounceAnswer;
    /** The full id of the gateway. Missing if the message was refused. */
    id?: string;
    /** The gateway was offline or unknown before this message. */
    cameOnline: boolean;
    /** The gateway did not connect devices before this message. */
    newlyConnects: boolean;
}

/** A gateway as `getStatus` lists it. */
export interface GatewayInfo extends GattOffer {
    /** "<sender>:<gatewayId>", as in `BlePacket.radio`. */
    id: string;
    /** The instance that delivers the advertisements, e.g. "esphome.0". */
    sender: string;
    /** Its id within that instance, e.g. "proxy-og". */
    gatewayId: string;
    connected: boolean;
    /** When the last advertisement came. */
    lastAdvertisement?: number;
    /** Advertisements received since the adapter started. */
    advertisements: number;
    /** How many of them were skipped because another receiver delivered the same packet first. */
    duplicates: number;
    /** How many more connections it can open now, if it says so: others may use it as well. */
    freeConnections?: number;
}

interface SupplierEntry extends GatewayInfo {
    /** When it last sent anything, empty items included. */
    lastMessage: number;
}

function invalid(error: string): InvalidPayload {
    return { error, code: 'INVALID_PAYLOAD' };
}

/** The `gatewayId` of a message, if it is valid. */
function parseGatewayId(payload: unknown): { gatewayId: string } | InvalidPayload {
    if (payload == null || typeof payload !== 'object') {
        return invalid('The message must be an object');
    }
    const { gatewayId } = payload as Record<string, unknown>;
    return typeof gatewayId === 'string' && GATEWAY_ID_RE.test(gatewayId)
        ? { gatewayId }
        : invalid('"gatewayId" must consist of 1 to 64 letters, digits, "_", "-" or "."');
}

/**
 * Whether a radio (see `BlePacket.radio`) is the gateway of a supplier.
 *
 * @param radio "local", the id of a remote radio or "<instance>:<gatewayId>"
 */
export function isSupplierId(radio: string): boolean {
    return radio.includes(':');
}

/**
 * Validates a `gateway:advertisements` message. Invalid items are counted and
 * skipped; an invalid message as a whole is an error.
 *
 * @param payload the message as received
 */
export function parseGatewayAdvertisements(payload: unknown): ParsedGatewayAdvertisements | InvalidPayload {
    const id = parseGatewayId(payload);
    if ('error' in id) {
        return id;
    }
    const parsed = parseItems((payload as Record<string, unknown>).items);
    return 'error' in parsed ? parsed : { ...id, ...parsed };
}

/** Knows the gateways of all suppliers that sent something since the adapter started. */
export class SupplierRegistry {
    private readonly gateways = new Map<string, SupplierEntry>();

    /** Whether a gateway is online: any, or any of one instance. */
    public hasConnected(sender?: string): boolean {
        for (const g of this.gateways.values()) {
            if (g.connected && (sender === undefined || g.sender === sender)) {
                return true;
            }
        }
        return false;
    }

    public get(id: string): GatewayInfo | undefined {
        return this.gateways.get(id);
    }

    /**
     * A `gateway:advertisements` message.
     *
     * @param sender the sending instance, e.g. "esphome.0"
     * @param payload the message as received
     * @param now the current time
     */
    public receive(sender: string, payload: unknown, now = Date.now()): SupplierDelivery {
        const parsed = parseGatewayAdvertisements(payload);
        if ('error' in parsed) {
            return { response: parsed, advertisements: [], cameOnline: false };
        }
        const { gateway, cameOnline } = this.heardFrom(sender, parsed.gatewayId, now);
        if (parsed.advertisements.length) {
            gateway.lastAdvertisement = now;
            gateway.advertisements += parsed.advertisements.length;
        }
        return {
            response: { ok: true, accepted: parsed.advertisements.length, rejected: parsed.rejected },
            id: gateway.id,
            advertisements: parsed.advertisements,
            cameOnline,
        };
    }

    /**
     * A `gateway:announce` message.
     *
     * @param sender the sending instance, e.g. "esphome.0"
     * @param payload the message as received
     * @param now the current time
     */
    public announce(sender: string, payload: unknown, now = Date.now()): SupplierAnnouncement {
        const parsed = parseGatewayId(payload);
        if ('error' in parsed) {
            return { response: parsed, cameOnline: false, newlyConnects: false };
        }
        const message = payload as Record<string, unknown>;
        const { gateway, cameOnline } = this.heardFrom(sender, parsed.gatewayId, now);
        const before = gateway.gatt;
        const free = message.freeConnections;
        Object.assign(gateway, parseGattOffer(message), {
            freeConnections: Number.isInteger(free) ? (free as number) : undefined,
        });
        return { response: { ok: true }, id: gateway.id, cameOnline, newlyConnects: gateway.gatt && !before };
    }

    /**
     * The gateway a message about GATT is from, if it is online. The message is a sign of life.
     *
     * @param sender the sending instance, e.g. "esphome.0"
     * @param gatewayId its id within that instance
     * @param now the current time
     */
    public senderOf(sender: string, gatewayId: unknown, now = Date.now()): GatewayInfo | undefined {
        const gateway = this.gateways.get(`${sender}:${String(gatewayId)}`);
        if (!gateway?.connected) {
            return undefined;
        }
        gateway.lastMessage = now;
        return gateway;
    }

    /** Counts a packet of a gateway that was skipped because another receiver delivered it first. */
    public countDuplicate(id: string): void {
        const gateway = this.gateways.get(id);
        if (gateway) {
            gateway.duplicates++;
        }
    }

    /** Takes the gateways offline that sent nothing for too long, and returns them. */
    public expire(now = Date.now()): GatewayInfo[] {
        return this.disconnect(g => now - g.lastMessage >= SUPPLIER_TIMEOUT_MS);
    }

    /** Takes all gateways of an instance offline (it stopped), and returns them. */
    public senderGone(sender: string): GatewayInfo[] {
        return this.disconnect(g => g.sender === sender);
    }

    /** The gateways as `getStatus` lists them. */
    public info(): GatewayInfo[] {
        return [...this.gateways.values()].map(({ lastMessage: _lastMessage, ...info }) => ({ ...info }));
    }

    private heardFrom(sender: string, gatewayId: string, now: number): { gateway: SupplierEntry; cameOnline: boolean } {
        const id = `${sender}:${gatewayId}`;
        let gateway = this.gateways.get(id);
        if (!gateway) {
            gateway = {
                id,
                sender,
                gatewayId,
                connected: false,
                advertisements: 0,
                duplicates: 0,
                lastMessage: now,
                ...parseGattOffer({}),
            };
            this.gateways.set(id, gateway);
        }
        const cameOnline = !gateway.connected;
        gateway.connected = true;
        gateway.lastMessage = now;
        return { gateway, cameOnline };
    }

    private disconnect(gone: (g: SupplierEntry) => boolean): GatewayInfo[] {
        const list = [...this.gateways.values()].filter(g => g.connected && gone(g));
        for (const g of list) {
            g.connected = false;
            g.gatt = false; // announced again when it is back
        }
        return list;
    }
}

// Ids that stay readable with "." and ":" replaced by "_": without a "_" of their
// own, no two of them become alike.
const READABLE_ID_RE = /^[a-z0-9-]+\.\d+:[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*$/;

/**
 * The part of an object id for a gateway: "esphome.0:proxy-og" → "esphome_0_proxy-og".
 * A "." would open another level in the object tree. Ids that could become alike
 * that way ("a.b" and "a_b") get a hash of the full id appended. The same rule as
 * in ioBroker.ble2, so a gateway has the same name in both.
 *
 * @param id full id of the gateway
 */
export function supplierObjectId(id: string): string {
    const readable = id.replace(/[^A-Za-z0-9-]/g, '_');
    return READABLE_ID_RE.test(id)
        ? readable
        : `${readable}__${createHash('sha256').update(id).digest('hex').slice(0, 12)}`;
}
