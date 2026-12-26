// Several receivers in one house hear the same packet of a device. The first copy
// goes to the subscribers, the copies of the other receivers are dropped. One rule
// for every receiver: the own controller, remote radios (apps) and the receivers of
// other adapters.
//
// A copy has the same content and comes from another receiver within
// DUPLICATE_WINDOW_MS. The same receiver hearing a packet again is the device
// repeating it: passed on. The parsed content is compared, not the bytes, because
// noble does not hand out the bytes the own controller received.

import type { Advertisement } from './scanner';
import { normalizeUuid } from './uuid';

/** Copies of one packet arrive within this time (receivers send in batches). */
export const DUPLICATE_WINDOW_MS = 1000;
/** At most this many packets per device are remembered. */
const MAX_PACKETS = 16;

interface Delivered {
    radio: string;
    ts: number;
    content: string;
}

// What the device sent. Signal, address type and `connectable` are the receiver's, and so is
// the TX power: noble takes it from the controller's report where that has one.
function contentOf(adv: Advertisement): string {
    return JSON.stringify([
        adv.localName || '',
        (adv.serviceUuids || []).map(normalizeUuid),
        (adv.serviceData || []).map(sd => [normalizeUuid(sd.uuid), sd.data.toString('hex')]),
        adv.manufacturerData?.toString('hex') || '',
    ]);
}

export class DuplicateFilter {
    private readonly delivered = new Map<string, Delivered[]>();

    /**
     * Whether another receiver already delivered this packet. If not, it is
     * remembered as delivered.
     *
     * @param adv the packet, with one manufacturer data block (packetsOf)
     * @param radio who received it, as in `BlePacket.radio`
     * @param now the current time
     */
    public isDuplicate(adv: Advertisement, radio: string, now = Date.now()): boolean {
        const recent = (this.delivered.get(adv.address) || []).filter(d => now - d.ts < DUPLICATE_WINDOW_MS);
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
    public prune(now = Date.now()): void {
        for (const [address, list] of this.delivered) {
            if (!list.some(d => now - d.ts < DUPLICATE_WINDOW_MS)) {
                this.delivered.delete(address);
            }
        }
    }
}
