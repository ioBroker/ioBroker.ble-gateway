"use strict";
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
Object.defineProperty(exports, "__esModule", { value: true });
exports.SupplierRegistry = exports.SUPPLIER_CHECK_MS = exports.SUPPLIER_TIMEOUT_MS = exports.GATEWAY_ADVERTISEMENTS = void 0;
exports.isSupplierId = isSupplierId;
exports.parseGatewayAdvertisements = parseGatewayAdvertisements;
exports.supplierObjectId = supplierObjectId;
const node_crypto_1 = require("node:crypto");
const radios_1 = require("./radios");
/** Advertisements of a supplier (supplier → gateway). */
exports.GATEWAY_ADVERTISEMENTS = 'gateway:advertisements';
/** A gateway that sent nothing for this long is offline. */
exports.SUPPLIER_TIMEOUT_MS = 60000;
/** How often the gateways are checked for that. */
exports.SUPPLIER_CHECK_MS = 5000;
const GATEWAY_ID_RE = /^[A-Za-z0-9_.-]{1,64}$/;
function invalid(error) {
    return { error, code: 'INVALID_PAYLOAD' };
}
/**
 * Whether a radio (see `BlePacket.radio`) is the gateway of a supplier.
 *
 * @param radio "local", the id of a remote radio or "<instance>:<gatewayId>"
 */
function isSupplierId(radio) {
    return radio.includes(':');
}
/**
 * Validates a `gateway:advertisements` message. Invalid items are counted and
 * skipped; an invalid message as a whole is an error.
 *
 * @param payload the message as received
 */
function parseGatewayAdvertisements(payload) {
    if (payload == null || typeof payload !== 'object') {
        return invalid('The message must be an object');
    }
    const { gatewayId, items } = payload;
    if (typeof gatewayId !== 'string' || !GATEWAY_ID_RE.test(gatewayId)) {
        return invalid('"gatewayId" must consist of 1 to 64 letters, digits, "_", "-" or "."');
    }
    const parsed = (0, radios_1.parseItems)(items);
    return 'error' in parsed ? parsed : { gatewayId, ...parsed };
}
/** Knows the gateways of all suppliers that sent something since the adapter started. */
class SupplierRegistry {
    gateways = new Map();
    /** Whether a gateway is online: any, or any of one instance. */
    hasConnected(sender) {
        for (const g of this.gateways.values()) {
            if (g.connected && (sender === undefined || g.sender === sender)) {
                return true;
            }
        }
        return false;
    }
    get(id) {
        return this.gateways.get(id);
    }
    /**
     * A `gateway:advertisements` message.
     *
     * @param sender the sending instance, e.g. "esphome.0"
     * @param payload the message as received
     * @param now the current time
     */
    receive(sender, payload, now = Date.now()) {
        const parsed = parseGatewayAdvertisements(payload);
        if ('error' in parsed) {
            return { response: parsed, advertisements: [], cameOnline: false };
        }
        const id = `${sender}:${parsed.gatewayId}`;
        let gateway = this.gateways.get(id);
        if (!gateway) {
            gateway = {
                id,
                sender,
                connected: false,
                advertisements: 0,
                duplicates: 0,
                lastMessage: now,
            };
            this.gateways.set(id, gateway);
        }
        const cameOnline = !gateway.connected;
        gateway.connected = true;
        gateway.lastMessage = now;
        if (parsed.advertisements.length) {
            gateway.lastAdvertisement = now;
            gateway.advertisements += parsed.advertisements.length;
        }
        return {
            response: { ok: true, accepted: parsed.advertisements.length, rejected: parsed.rejected },
            id,
            advertisements: parsed.advertisements,
            cameOnline,
        };
    }
    /** Counts a packet of a gateway that was skipped because another receiver delivered it first. */
    countDuplicate(id) {
        const gateway = this.gateways.get(id);
        if (gateway) {
            gateway.duplicates++;
        }
    }
    /** Takes the gateways offline that sent nothing for too long, and returns them. */
    expire(now = Date.now()) {
        return this.disconnect(g => now - g.lastMessage >= exports.SUPPLIER_TIMEOUT_MS);
    }
    /** Takes all gateways of an instance offline (it stopped), and returns them. */
    senderGone(sender) {
        return this.disconnect(g => g.sender === sender);
    }
    /** The gateways as `getStatus` lists them. */
    info() {
        return [...this.gateways.values()].map(({ lastMessage: _lastMessage, ...info }) => ({ ...info }));
    }
    disconnect(gone) {
        const list = [...this.gateways.values()].filter(g => g.connected && gone(g));
        for (const g of list) {
            g.connected = false;
        }
        return list;
    }
}
exports.SupplierRegistry = SupplierRegistry;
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
function supplierObjectId(id) {
    const readable = id.replace(/[^A-Za-z0-9-]/g, '_');
    return READABLE_ID_RE.test(id)
        ? readable
        : `${readable}__${(0, node_crypto_1.createHash)('sha256').update(id).digest('hex').slice(0, 12)}`;
}
//# sourceMappingURL=suppliers.js.map