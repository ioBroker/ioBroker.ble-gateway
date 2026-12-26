/** A subscription while its `subscribe` is set up, see {@link SubscriptionTable.begin}. */
export interface SubscriptionSetup {
    /** Whether the subscription is still the one registered under its key: not unsubscribed or replaced. */
    isCurrent(): boolean;
    /** The setup is done: the subscription may be put back when a later one with the same key fails. */
    complete(): void;
    /** The setup failed: removes the subscription, or puts back the one it replaced if that one was complete. */
    fail(): void;
}
/**
 * The subscriptions by key. A subscription is registered before its setup starts, so an unsubscribe that
 * arrives meanwhile finds it and an unsubscribe of another subscriber does not stop a scan it needs.
 */
export declare class SubscriptionTable<T extends object> {
    #private;
    constructor(entries: Map<string, T>);
    /** Registers `entry` under `key`, in place of the subscription registered there. */
    begin(key: string, entry: T): SubscriptionSetup;
}
