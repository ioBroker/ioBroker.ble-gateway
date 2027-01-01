import { type Advertisement } from './scanner';
import { RecentMtuRequests } from './noble-hci-patch';
import type { GattConnectionInfo } from '../types';
export declare const GATT_METHODS: readonly ["connect", "subscribe", "unsubscribe", "write", "writeAndSubscribe", "read", "descriptors", "readDescriptor", "writeDescriptor", "disconnect", "dropOwner", "disconnectAll"];
export type GattMethod = (typeof GATT_METHODS)[number];
export type WorkerRequest = {
    id: number;
    method: string;
    args: unknown[];
};
export type WorkerEvent = {
    type: 'reply';
    id: number;
    result?: unknown;
    error?: string;
    code?: string;
} | {
    type: 'log';
    level: 'info' | 'warn' | 'error' | 'debug';
    message: string;
} | {
    type: 'advertisement';
    adv: Advertisement;
} | {
    type: 'push';
    owner: string;
    command: string;
    message: unknown;
} | {
    type: 'state';
    powerState: string;
    scanning: boolean;
    scanRefused?: number;
    holding: boolean;
    connections: GattConnectionInfo[];
};
export interface WorkerRuntime {
    waitPoweredOn(): Promise<void>;
    start(): Promise<void>;
    stop(): Promise<void>;
    restart(): Promise<void>;
    prepareBonding(): Promise<void>;
    request(method: GattMethod, args: unknown[]): Promise<unknown>;
    shutdown(): Promise<void>;
}
export declare function createWorkerRuntime(noble: any, emit: (event: WorkerEvent) => void, connectionIdOffset?: number, recentMtu?: RecentMtuRequests): WorkerRuntime;
export declare function serveWorker(runtime: WorkerRuntime, emit: (event: WorkerEvent) => void): void;
