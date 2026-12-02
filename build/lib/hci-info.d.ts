import type { AdapterTimers } from './timers';
export interface HciInfo {
    devId: number;
    address: string;
    name: string;
}
export declare function readHciInfos(timers: AdapterTimers, timeoutMs?: number): Promise<HciInfo[]>;
