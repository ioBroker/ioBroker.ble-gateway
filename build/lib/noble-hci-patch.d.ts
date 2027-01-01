/** Smallest ATT MTU of every BLE link. */
export declare const ATT_DEFAULT_MTU = 23;
/** Largest ATT MTU (an attribute value has at most 512 bytes). */
export declare const ATT_MAX_MTU = 517;
/** One isolated raw-controller worker's short-lived explicit MTU requests. */
export declare class RecentMtuRequests {
    private readonly now;
    private readonly intents;
    constructor(now?: () => number);
    /** Forget an old request immediately when a subsequent caller omits MTU. */
    clear(address: string): void;
    /** Record immediately before connect; only the same attempt may settle it. */
    begin(address: string, mtu: number | undefined, connectMs: number): (succeeded: boolean) => void;
    /** A single initial MTU exchange may consume the exact device's request. */
    take(address: string): number | undefined;
}
/** The part of noble's HCI `Gatt` instance the GATT proxy uses. */
export interface HciGattEvents {
    on(event: 'attError' | 'attSecurityRequired' | 'attSecurityResolved', listener: (address: string, info: AttErrorInfo) => void): unknown;
    removeListener(event: 'attError' | 'attSecurityRequired' | 'attSecurityResolved', listener: (address: string, info: AttErrorInfo) => void): unknown;
    /** ATT MTU of the link. */
    _mtu?: number;
    /** ATT MTU noble asks the device for. */
    _desired_mtu?: number;
}
/** An error response of the device to one of our requests. */
export interface AttErrorInfo {
    /** Opcode of the failed request, e.g. 0x12 (write request). */
    requestOpcode: number;
    /** Attribute handle the error refers to. */
    handle: number;
    /** ATT error code, e.g. 0x0d (invalid attribute value length). */
    code: number;
}
/** Text of an ATT error, e.g. "ATT error 0x0d (invalid attribute value length)". */
export declare function attErrorText(code: number): string;
/**
 * Patch the prototype of noble's HCI `Gatt` (see the header). Idempotent.
 *
 * @param gattPrototype `require('@stoprocent/noble/lib/hci-socket/gatt.js').prototype`
 * @param recentMtu optional one-time lookup scoped to the isolated raw worker
 * @param onRestoredMtu optional sanitized diagnostic for a changed late request
 * @returns false if noble's internals differ from what the patch expects (nothing was changed)
 */
export declare function applyNobleHciPatch(gattPrototype: unknown, recentMtu?: (address: string) => number | undefined, onRestoredMtu?: (mtu: number) => void): boolean;
/**
 * The HCI `Gatt` instance of a connected noble peripheral, or undefined (other
 * binding, not connected, noble internals changed).
 */
export declare function getHciGatt(peripheral: any): HciGattEvents | undefined;
