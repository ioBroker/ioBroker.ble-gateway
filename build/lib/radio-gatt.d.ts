import type { AdapterTimers } from './timers';
import type { RemoteRadio } from './radios';
import { type SupplierRadio } from './suppliers';
import type { GattCharPayload, GattConnectPayload, GattConnectResult, GattConnectionInfo, GattDescriptorPayload, GattDescriptorWritePayload, GattSubscribePayload, GattWriteAndSubscribePayload, GattWritePayload } from '../types';
interface MinimalLogger {
    info(msg: string): void;
    warn(msg: string): void;
    error(msg: string): void;
    debug(msg: string): void;
}
/** Who carries out the commands: an app, or the receiver of another adapter. */
export type GattRadio = RemoteRadio | SupplierRadio;
/** What the radio GATT needs from the gateway. */
export interface RadioGattHost {
    log: MinimalLogger;
    timers: AdapterTimers;
    /** The registered radio, or the gateway of a supplier, of an id. */
    radio(id: string): GattRadio | undefined;
    /** Send a command to the app of a radio, or have it carried out by a supplier (supplier-gatt.ts). */
    push(radio: GattRadio, data: Record<string, unknown>): void;
    /** Push a message to an instance (the owner of a connection). */
    send(instance: string, command: string, message: unknown): void;
    /** The set of connections changed. */
    onChange(): void;
}
/** Prefix of the ids of connections through a radio. */
export declare const RADIO_CONNECTION_PREFIX = "rgatt";
/** An operation through a radio: the gateway's 5 s plus the way over socket and Wi-Fi. */
export declare const RADIO_OP_TIMEOUT_MS = 8000;
/** A connect through a radio: its connect timeout plus service discovery and the way. */
export declare const RADIO_CONNECT_EXTRA_MS = 15000;
export declare class RadioGatt {
    private readonly host;
    private readonly connections;
    private readonly pending;
    private readonly connectLocks;
    private readonly connecting;
    private counter;
    private requests;
    constructor(host: RadioGattHost);
    get size(): number;
    /** Whether a connection id is one of ours. */
    owns(connectionId: unknown): boolean;
    hasOwner(owner: string): boolean;
    /** The owner of a connection to an address, if there is one. */
    ownerOf(address: string): {
        owner: string;
        radio: string;
    } | undefined;
    /** An established, connecting or queued remote link to this exact address. */
    hasWorkFor(address: string): boolean;
    countOf(radio: string): number;
    list(): (GattConnectionInfo & {
        radio: string;
    })[];
    connect(owner: string, radio: GattRadio, payload: GattConnectPayload): Promise<GattConnectResult & {
        radio: string;
    }>;
    private doConnect;
    subscribe(owner: string, p: GattSubscribePayload): Promise<void>;
    unsubscribe(owner: string, p: GattCharPayload): Promise<void>;
    write(owner: string, p: GattWritePayload): Promise<void>;
    /** Write, and subscribe on the write response: one command for the app (see the header). */
    writeAndSubscribe(owner: string, p: GattWriteAndSubscribePayload): Promise<void>;
    private writeOp;
    read(owner: string, p: GattCharPayload): Promise<string>;
    descriptors(owner: string, p: GattCharPayload): Promise<string[]>;
    readDescriptor(owner: string, p: GattDescriptorPayload): Promise<string>;
    writeDescriptor(owner: string, p: GattDescriptorWritePayload): Promise<void>;
    disconnect(owner: string, connectionId: string): Promise<void>;
    /** Close every connection of an instance (it died or unsubscribed everything). */
    dropOwner(owner: string): Promise<number>;
    /**
     * A radio went, or may no longer connect: its connections end, their owners hear
     * `gattDisconnected`, and what was waiting for it fails.
     *
     * @param radioId the radio
     * @param reason why, for the owners
     * @param tell also ask the app to drop the links (it is still there)
     */
    dropRadio(radioId: string, reason: string, tell: boolean): number;
    /** The gateway stops: forget everything (the radios hear "bye"). */
    clear(): void;
    /**
     * `radio:result` of a radio. False when nothing waits for it any more (it came too late,
     * or belongs to another radio): the app then drops what it made for it.
     *
     * @param radio the radio that sent it
     * @param payload the message
     */
    handleResult(radio: Pick<GattRadio, 'id'>, payload: Record<string, unknown>): boolean;
    /**
     * `radio:notify`: a notification or indication for the owner of the connection.
     *
     * @param radio the radio that sent it
     * @param payload the message
     */
    handleNotify(radio: Pick<GattRadio, 'id'>, payload: Record<string, unknown>): void;
    /**
     * `radio:disconnected`: the link dropped without the owner asking for it.
     *
     * @param radio the radio that sent it
     * @param payload the message
     */
    handleDisconnected(radio: Pick<GattRadio, 'id'>, payload: Record<string, unknown>): void;
    private byConn;
    private getConn;
    private request;
    private op;
    private close;
    private cleanup;
}
/** Why a radio cannot serve a connection that needs `gattWriteAndSubscribe`. */
export declare function noWriteAndSubscribe(radioId: string): string;
export {};
