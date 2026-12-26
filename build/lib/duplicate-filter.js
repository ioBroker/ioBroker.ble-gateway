"use strict";
// Several receivers in one house hear the same packet of a device. The first copy
// goes to the subscribers, the copies of the other receivers are dropped. One rule
// for every receiver: the own controller, remote radios (apps) and the receivers of
// other adapters.
//
// A copy has the same content and comes from another receiver within
// DUPLICATE_WINDOW_MS. The same receiver hearing a packet again is the device
// repeating it: passed on. The parsed content is compared, not the bytes, because
// noble does not hand out the bytes the own controller received.
Object.defineProperty(exports, "__esModule", { value: true });
exports.DuplicateFilter = exports.DUPLICATE_WINDOW_MS = void 0;
const uuid_1 = require("./uuid");
/** Copies of one packet arrive within this time (receivers send in batches). */
exports.DUPLICATE_WINDOW_MS = 1000;
/** At most this many packets per device are remembered. */
const MAX_PACKETS = 16;
// What the device sent. Signal, address type and `connectable` are the receiver's, and so is
// the TX power: noble takes it from the controller's report where that has one.
function contentOf(adv) {
    return JSON.stringify([
        adv.localName || '',
        (adv.serviceUuids || []).map(uuid_1.normalizeUuid),
        (adv.serviceData || []).map(sd => [(0, uuid_1.normalizeUuid)(sd.uuid), sd.data.toString('hex')]),
        adv.manufacturerData?.toString('hex') || '',
    ]);
}
class DuplicateFilter {
    delivered = new Map();
    /**
     * Whether another receiver already delivered this packet. If not, it is
     * remembered as delivered.
     *
     * @param adv the packet, with one manufacturer data block (packetsOf)
     * @param radio who received it, as in `BlePacket.radio`
     * @param now the current time
     */
    isDuplicate(adv, radio, now = Date.now()) {
        const recent = (this.delivered.get(adv.address) || []).filter(d => now - d.ts < exports.DUPLICATE_WINDOW_MS);
        const content = contentOf(adv);
        const duplicate = recent.some(d => d.radio !== radio && d.content === content);
        if (!duplicate) {
            recent.push({ radio, ts: now, content });
            if (recent.length > MAX_PACKETS) {
                recent.shift();
            }
        }
        this.delivered.set(adv.address, recent);
        return duplicate;
    }
    /** Forgets what left the window (random addresses rotate). */
    prune(now = Date.now()) {
        for (const [address, list] of this.delivered) {
            if (!list.some(d => now - d.ts < exports.DUPLICATE_WINDOW_MS)) {
                this.delivered.delete(address);
            }
        }
    }
}
exports.DuplicateFilter = DuplicateFilter;
//# sourceMappingURL=duplicate-filter.js.map