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
export class SubscriptionTable<T extends object> {
    readonly #entries: Map<string, T>;
    readonly #complete = new WeakSet<T>();

    constructor(entries: Map<string, T>) {
        this.#entries = entries;
    }

    /** Registers `entry` under `key`, in place of the subscription registered there. */
    begin(key: string, entry: T): SubscriptionSetup {
        const previous = this.#entries.get(key);
        this.#entries.set(key, entry);
        const isCurrent = (): boolean => this.#entries.get(key) === entry;
        return {
            isCurrent,
            complete: () => {
                this.#complete.add(entry);
            },
            fail: () => {
                if (!isCurrent()) {
                    return;
                }
                if (previous && this.#complete.has(previous)) {
                    this.#entries.set(key, previous);
                } else {
                    this.#entries.delete(key);
                }
            },
        };
    }
}
