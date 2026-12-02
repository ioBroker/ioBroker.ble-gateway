export interface AdapterTimers {
    setTimeout: (callback: () => void, ms: number) => ioBroker.Timeout | undefined;
    clearTimeout: (timer: ioBroker.Timeout | undefined) => void;
    delay: (ms: number) => Promise<void>;
}
