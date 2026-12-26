import type { AdapterTimers } from './timers';
import type { GattCharPayload, GattConnectPayload, GattConnectResult, GattConnectionInfo, GattDescriptorPayload, GattDescriptorWritePayload, GattSubscribePayload, GattWriteAndSubscribePayload, GattWritePayload } from '../types';
interface MinimalLogger {
    info(msg: string): void;
    warn(msg: string): void;
    error(msg: string): void;
    debug(msg: string): void;
}
/** What the proxy needs from the gateway. */
export interface GattProxyHost {
    log: MinimalLogger;
    /** Timers of the adapter (js-controller clears them when it stops). */
    timers: AdapterTimers;
    /** Resolve the noble peripheral for a MAC: from the cache, or by scanning for it. */
    findPeripheral(address: string, timeoutMs: number): Promise<any>;
    /** Pause / resume the advertisement scan (nestable). */
    suspendScan(): Promise<void>;
    resumeScan(): Promise<void>;
    /** Push a message to an instance without waiting for an answer. */
    send(instance: string, command: string, message: unknown): void;
    /** The set of connections changed (for info states). */
    onChange(): void;
}
/** Timing of the scan pause around GATT work (see the header). */
export interface GattScanPauseTiming {
    /** Wait after pausing the scan before the first connect. */
    settleMs: number;
    /** Keep the scan paused this long after the last connection closed. */
    releaseDelayMs: number;
    /** Resume the scan after this long even while connections are open. */
    maxHoldMs: number;
}
interface TargetedGattDiscovery {
    serviceUuid: string;
    characteristicUuids: string[];
}
/** Validate optional discovery arguments before opening a link or choosing a radio. */
export declare function targetedGattDiscovery(payload: GattConnectPayload): TargetedGattDiscovery | undefined;
export declare class GattProxy {
    private readonly host;
    private readonly connections;
    private connectLock;
    private readonly connecting;
    private counter;
    private readonly timing;
    private holding;
    private holdSince;
    private releaseTimer;
    constructor(host: GattProxyHost, timing?: Partial<GattScanPauseTiming>);
    /** True while the proxy keeps the scan paused. */
    isHoldingScan(): boolean;
    get size(): number;
    hasOwner(owner: string): boolean;
    list(): GattConnectionInfo[];
    connect(owner: string, payload: GattConnectPayload): Promise<GattConnectResult>;
    private doConnect;
    /**
     * The noble all-services helper overlaps per-service requests. Do not use it
     * for an opted-in connection; discover one actual service and then its characteristics.
     */
    private discoverTargeted;
    subscribe(owner: string, p: GattSubscribePayload): Promise<void>;
    unsubscribe(owner: string, p: GattCharPayload): Promise<void>;
    write(owner: string, p: GattWritePayload): Promise<void>;
    /**
     * Write to one characteristic and, as soon as the device confirmed the write,
     * subscribe to another one. It is one step of the connection's op chain, so
     * neither another operation nor the message bus gets in between: the device
     * answers a handshake request (Matter BTP: C1) by an indication (C2) that must
     * not find the subscription missing.
     */
    writeAndSubscribe(owner: string, p: GattWriteAndSubscribePayload): Promise<void>;
    read(owner: string, p: GattCharPayload): Promise<string>;
    /** UUIDs of the descriptors of a characteristic. */
    descriptors(owner: string, p: GattCharPayload): Promise<string[]>;
    readDescriptor(owner: string, p: GattDescriptorPayload): Promise<string>;
    writeDescriptor(owner: string, p: GattDescriptorWritePayload): Promise<void>;
    disconnect(owner: string, connectionId: string): Promise<void>;
    /** Close every connection of an instance (it died or unsubscribed everything). */
    dropOwner(owner: string): Promise<number>;
    disconnectAll(): Promise<void>;
    private withTimeout;
    private holdScan;
    private releaseScanNow;
    private releaseScanSoon;
    private getConn;
    private addNotifyListener;
    private removeNotifyListener;
    private writeValue;
    private discoverDescriptors;
    private findDescriptor;
    private withAttErrors;
    private op;
    private findChar;
    private enqueue;
    private handleLinkLoss;
    private close;
    private cleanup;
}
export {};
