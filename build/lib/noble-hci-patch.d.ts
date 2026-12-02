/** Smallest ATT MTU of every BLE link. */
export declare const ATT_DEFAULT_MTU = 23;
/** Largest ATT MTU (an attribute value has at most 512 bytes). */
export declare const ATT_MAX_MTU = 517;
/** The part of noble's HCI `Gatt` instance the GATT proxy uses. */
export interface HciGattEvents {
    on(event: 'attError', listener: (address: string, info: AttErrorInfo) => void): unknown;
    removeListener(event: 'attError', listener: (address: string, info: AttErrorInfo) => void): unknown;
    /** ATT MTU of the link. */
    _mtu?: number;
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
 * @returns false if noble's internals differ from what the patch expects (nothing was changed)
 */
export declare function applyNobleHciPatch(gattPrototype: unknown): boolean;
/**
 * The HCI `Gatt` instance of a connected noble peripheral, or undefined (other
 * binding, not connected, noble internals changed).
 */
export declare function getHciGatt(peripheral: any): HciGattEvents | undefined;
