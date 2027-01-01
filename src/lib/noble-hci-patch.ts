// Fixes in the GATT client of noble's Raw HCI binding
// (@stoprocent/noble lib/hci-socket/gatt.js) that the GATT proxy relies on.
//
// 1. MTU: noble stores the MTU the device announces as the ATT MTU of the
//    link. The ATT MTU is the smaller of both sides (Core Spec Vol 3 Part F
//    3.4.2.2). With a device announcing more than noble requested, noble sent
//    single writes larger than the link allows and ended long reads too early
//    (it treats a response shorter than the MTU as the last part).
// 2. ATT errors: noble ignores an error response to a write (callers only see
//    a timeout), and it swallows "Invalid PDU" errors without completing the
//    request, which stalls every later request on that link. Every error
//    response to a request now completes it and is emitted as `attError`.
// 3. Long writes: after an error response to a prepared write, noble sent the
//    remaining parts and executed the write, which commits partial data. The
//    rest of that long write is dropped now and the prepared writes are
//    cancelled.
// 4. Encryption: when the link becomes encrypted, noble sends the pending
//    request again, which is right only if the device rejected it for missing
//    encryption. If the encryption was started otherwise, the device answers
//    both copies, and from then on every response completes the request after
//    the one it belongs to: the service discovery listed characteristics under
//    the wrong service. Only a rejected request is sent again now.
//
// The patch touches private prototypes of noble. It checks them first and
// leaves noble alone if they changed; the proxy then works as before (errors
// show up as timeouts).

const ATT_CID = 0x0004;
const ATT_OP_ERROR = 0x01;
const ATT_OP_MTU_RESP = 0x03;
const ATT_ECODE_AUTHENTICATION = 0x05;
const ATT_ECODE_AUTHORIZATION = 0x08;
const ATT_ECODE_INSUFF_ENC = 0x0f;

/** Smallest ATT MTU of every BLE link. */
export const ATT_DEFAULT_MTU = 23;
/** Largest ATT MTU (an attribute value has at most 512 bytes). */
export const ATT_MAX_MTU = 517;

// Noble's Raw HCI Gatt constructor defaults to 256 when a late successful
// HCI connection event no longer matches an in-flight connection request.
const NOBLE_DEFAULT_DESIRED_MTU = 256;
const LATE_MTU_WINDOW_MS = 5000;
const MAX_MTU_INTENTS = 64;

interface MtuIntent {
    mtu: number;
    expires: number;
}

/** One isolated raw-controller worker's short-lived explicit MTU requests. */
export class RecentMtuRequests {
    private readonly intents = new Map<string, MtuIntent>();

    public constructor(private readonly now: () => number = Date.now) {}

    /** Forget an old request immediately when a subsequent caller omits MTU. */
    public clear(address: string): void {
        this.intents.delete(address.toLowerCase());
    }

    /** Record immediately before connect; only the same attempt may settle it. */
    public begin(address: string, mtu: number | undefined, connectMs: number): (succeeded: boolean) => void {
        const key = address.toLowerCase();
        this.intents.delete(key);
        if (mtu === undefined || !Number.isInteger(mtu) || mtu < ATT_DEFAULT_MTU || mtu > ATT_MAX_MTU) {
            return () => undefined;
        }
        const now = this.now();
        for (const [candidate, intent] of this.intents) {
            if (intent.expires <= now) {
                this.intents.delete(candidate);
            }
        }
        if (this.intents.size >= MAX_MTU_INTENTS) {
            this.intents.delete(this.intents.keys().next().value!);
        }
        const intent = { mtu, expires: now + Math.max(0, Math.min(60000, connectMs)) + LATE_MTU_WINDOW_MS };
        this.intents.set(key, intent);
        return (succeeded: boolean): void => {
            if (this.intents.get(key) !== intent) {
                return;
            }
            if (succeeded) {
                this.intents.delete(key);
            } else {
                intent.expires = Math.min(intent.expires, this.now() + LATE_MTU_WINDOW_MS);
            }
        };
    }

    /** A single initial MTU exchange may consume the exact device's request. */
    public take(address: string): number | undefined {
        if (typeof address !== 'string') {
            return undefined;
        }
        const key = address.toLowerCase();
        const intent = this.intents.get(key);
        this.intents.delete(key);
        return intent && intent.expires > this.now() ? intent.mtu : undefined;
    }
}

const PATCHED = Symbol.for('iobroker.ble-gateway.noble-hci-patch');

/** The part of noble's HCI `Gatt` instance the GATT proxy uses. */
export interface HciGattEvents {
    on(
        event: 'attError' | 'attSecurityRequired' | 'attSecurityResolved',
        listener: (address: string, info: AttErrorInfo) => void,
    ): unknown;
    removeListener(
        event: 'attError' | 'attSecurityRequired' | 'attSecurityResolved',
        listener: (address: string, info: AttErrorInfo) => void,
    ): unknown;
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

interface QueuedCommand {
    buffer: Buffer;
    callback: ((data: Buffer) => void) | null;
    writeCallback: (() => void) | null;
}

interface HciGatt {
    _address: string;
    _mtu: number;
    _desired_mtu: number;
    _security?: string;
    _commandQueue: QueuedCommand[];
    _currentCommand: QueuedCommand | null;
    _characteristics: Record<string, Record<string, { valueHandle: number }>>;
    _queueCommand(buffer: Buffer, callback?: ((data: Buffer) => void) | null, writeCallback?: () => void): void;
    mtuRequest(mtu: number): Buffer;
    executeWriteRequest(handle: number, cancelPreparedWrites: boolean): Buffer;
    writeAtt(data: Buffer): void;
    onAclStreamEncrypt(encrypt: unknown): void;
    emit(event: string, ...args: unknown[]): boolean;
}

interface LongWrite {
    handle: number | undefined;
    failed: boolean;
}

const ATT_ERROR_NAMES: Record<number, string> = {
    0x01: 'invalid handle',
    0x02: 'read not permitted',
    0x03: 'write not permitted',
    0x04: 'invalid PDU',
    0x05: 'insufficient authentication',
    0x06: 'request not supported',
    0x07: 'invalid offset',
    0x08: 'insufficient authorization',
    0x09: 'prepare queue full',
    0x0a: 'attribute not found',
    0x0b: 'attribute not long',
    0x0c: 'insufficient encryption key size',
    0x0d: 'invalid attribute value length',
    0x0e: 'unlikely error',
    0x0f: 'insufficient encryption',
    0x10: 'unsupported group type',
    0x11: 'insufficient resources',
};

/** Text of an ATT error, e.g. "ATT error 0x0d (invalid attribute value length)". */
export function attErrorText(code: number): string {
    const name = ATT_ERROR_NAMES[code] || (code >= 0x80 ? 'application error' : 'unknown');
    return `ATT error 0x${code.toString(16).padStart(2, '0')} (${name})`;
}

/** Start the next queued commands, the way noble does after a response. */
function startQueued(gatt: HciGatt): void {
    gatt._currentCommand = null;
    while (gatt._commandQueue.length) {
        const cmd = gatt._commandQueue.shift()!;
        gatt._currentCommand = cmd;
        gatt.writeAtt(cmd.buffer);
        if (cmd.callback) {
            return;
        }
        cmd.writeCallback?.();
        gatt._currentCommand = null;
    }
}

/**
 * Patch the prototype of noble's HCI `Gatt` (see the header). Idempotent.
 *
 * @param gattPrototype `require('@stoprocent/noble/lib/hci-socket/gatt.js').prototype`
 * @param recentMtu optional one-time lookup scoped to the isolated raw worker
 * @param onRestoredMtu optional sanitized diagnostic for a changed late request
 * @returns false if noble's internals differ from what the patch expects (nothing was changed)
 */
export function applyNobleHciPatch(
    gattPrototype: unknown,
    recentMtu?: (address: string) => number | undefined,
    onRestoredMtu?: (mtu: number) => void,
): boolean {
    if (!gattPrototype || (typeof gattPrototype !== 'object' && typeof gattPrototype !== 'function')) {
        return false;
    }
    const proto = gattPrototype as Record<PropertyKey, unknown>;
    if (proto[PATCHED]) {
        return true;
    }
    const required = [
        'exchangeMtu',
        'mtuRequest',
        '_queueCommand',
        'longWrite',
        'onAclStreamData',
        'onAclStreamEncrypt',
        'executeWriteRequest',
        'writeAtt',
        'emit',
    ];
    if (required.some(name => typeof proto[name] !== 'function')) {
        return false;
    }

    // Commands of one long write → its state. Buffers are unique per command.
    const longWrites = new WeakMap<Buffer, LongWrite>();
    // Commands the patch queues itself: their errors are nobody's business.
    const internal = new WeakSet<Buffer>();
    // Keep the original ATT error while noble attempts link encryption for this command.
    const securityRequired = new WeakMap<Buffer, AttErrorInfo>();
    // Requests the device rejected until the link is encrypted.
    const awaitingEncryption = new WeakSet<Buffer>();

    const originalLongWrite = proto.longWrite as (this: HciGatt, ...args: unknown[]) => void;
    const originalOnAclStreamData = proto.onAclStreamData as (this: HciGatt, cid: number, data: Buffer) => void;

    proto.exchangeMtu = function (this: HciGatt): void {
        // A late successful connection may be adopted after Noble lost its
        // pending parameters. Restore the explicit request only when Noble
        // substituted its default. Normal non-default requests are retained.
        // Consume only an exchange that lost its native parameters. A
        // normal 333-byte exchange may precede a later duplicate/default
        // completion if Noble subsequently reports this attempt as failed.
        const intended = this._desired_mtu === NOBLE_DEFAULT_DESIRED_MTU ? recentMtu?.(this._address) : undefined;
        if (
            this._desired_mtu === NOBLE_DEFAULT_DESIRED_MTU &&
            intended !== undefined &&
            Number.isInteger(intended) &&
            intended >= ATT_DEFAULT_MTU &&
            intended <= ATT_MAX_MTU
        ) {
            this._desired_mtu = intended;
            if (intended !== NOBLE_DEFAULT_DESIRED_MTU) {
                onRestoredMtu?.(intended);
            }
        }
        this._queueCommand(this.mtuRequest(this._desired_mtu), (data: Buffer) => {
            if (data[0] === ATT_OP_MTU_RESP && data.length >= 3) {
                const peerMtu = data.readUInt16LE(1);
                this._mtu = Math.max(ATT_DEFAULT_MTU, Math.min(this._desired_mtu, peerMtu));
            }
            // An error response (no MTU exchange support) keeps the default MTU.
            this.emit('mtu', this._address, this._mtu);
        });
    };

    proto.longWrite = function (
        this: HciGatt,
        serviceUuid: string,
        characteristicUuid: string,
        data: Buffer,
        withoutResponse: boolean,
    ): void {
        const before = new Set<Buffer>(this._commandQueue.map(c => c.buffer));
        if (this._currentCommand) {
            before.add(this._currentCommand.buffer);
        }
        originalLongWrite.call(this, serviceUuid, characteristicUuid, data, withoutResponse);
        const state: LongWrite = {
            handle: this._characteristics?.[serviceUuid]?.[characteristicUuid]?.valueHandle,
            failed: false,
        };
        for (const cmd of [this._currentCommand, ...this._commandQueue]) {
            if (cmd && !before.has(cmd.buffer)) {
                longWrites.set(cmd.buffer, state);
            }
        }
    };

    proto.onAclStreamData = function (this: HciGatt, cid: number, data: Buffer): void {
        const cmd = this._currentCommand;
        if (cid === ATT_CID && cmd?.callback && Buffer.isBuffer(data)) {
            // A successful retry resolves this exact request, not the next operation.
            const pending = securityRequired.get(cmd.buffer);
            if (pending && data[0] === cmd.buffer[0] + 1) {
                securityRequired.delete(cmd.buffer);
                this.emit('attSecurityResolved', this._address, pending);
            }
        }
        if (
            cid !== ATT_CID ||
            !cmd ||
            !cmd.callback ||
            !Buffer.isBuffer(data) ||
            data.length < 5 ||
            data[0] !== ATT_OP_ERROR ||
            data[1] !== cmd.buffer[0]
        ) {
            originalOnAclStreamData.call(this, cid, data);
            return;
        }
        const code = data[4];
        if (
            (code === ATT_ECODE_AUTHENTICATION || code === ATT_ECODE_AUTHORIZATION || code === ATT_ECODE_INSUFF_ENC) &&
            this._security !== 'medium'
        ) {
            // noble encrypts the link, then the request is sent again (onAclStreamEncrypt)
            awaitingEncryption.add(cmd.buffer);
            // Report the reason but preserve noble's automatic link encryption and retry.
            // Never reject a request merely because encryption was needed.
            if (!internal.has(cmd.buffer)) {
                const info: AttErrorInfo = { requestOpcode: data[1], handle: data.readUInt16LE(2), code };
                securityRequired.set(cmd.buffer, info);
                this.emit('attSecurityRequired', this._address, info);
            }
            originalOnAclStreamData.call(this, cid, data);
            return;
        }

        const state = longWrites.get(cmd.buffer);
        if (state && !state.failed) {
            state.failed = true;
            // Drop the rest of this long write and cancel what the device prepared.
            for (let i = this._commandQueue.length - 1; i >= 0; i--) {
                if (longWrites.get(this._commandQueue[i].buffer) === state) {
                    this._commandQueue.splice(i, 1);
                }
            }
            if (state.handle !== undefined) {
                const cancel = this.executeWriteRequest(state.handle, true);
                internal.add(cancel);
                this._commandQueue.unshift({ buffer: cancel, callback: () => undefined, writeCallback: null });
            }
        }

        if (!internal.has(cmd.buffer)) {
            const info: AttErrorInfo = { requestOpcode: data[1], handle: data.readUInt16LE(2), code };
            this.emit('attError', this._address, info);
        }
        // Complete the request like noble does for other responses - noble
        // itself never completes it for "Invalid PDU", which stalls the link.
        try {
            cmd.callback(data);
        } finally {
            startQueued(this);
        }
    };

    proto.onAclStreamEncrypt = function (this: HciGatt, encrypt: unknown): void {
        if (!encrypt) {
            return;
        }
        this._security = 'medium';
        const pending = this._currentCommand?.buffer;
        if (pending && awaitingEncryption.delete(pending)) {
            this.writeAtt(pending);
        }
    };

    Object.defineProperty(proto, PATCHED, { value: true });
    return true;
}

/**
 * The HCI `Gatt` instance of a connected noble peripheral, or undefined (other
 * binding, not connected, noble internals changed).
 */
export function getHciGatt(peripheral: any): HciGattEvents | undefined {
    const gatt = peripheral?._noble?._bindings?._gatts?.[peripheral?.id];
    return gatt && typeof gatt.on === 'function' && typeof gatt.removeListener === 'function' ? gatt : undefined;
}
