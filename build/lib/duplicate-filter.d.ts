import type { Advertisement } from './scanner';
/** Copies of one packet arrive within this time (receivers send in batches). */
export declare const DUPLICATE_WINDOW_MS = 1000;
export declare class DuplicateFilter {
    private readonly delivered;
    /**
     * Whether another receiver already delivered this packet. If not, it is
     * remembered as delivered.
     *
     * @param adv the packet, with one manufacturer data block (packetsOf)
     * @param radio who received it, as in `BlePacket.radio`
     * @param now the current time
     */
    isDuplicate(adv: Advertisement, radio: string, now?: number): boolean;
    /** Forgets what left the window (random addresses rotate). */
    prune(now?: number): void;
}
