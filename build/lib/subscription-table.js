"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.SubscriptionTable = void 0;
/**
 * The subscriptions by key. A subscription is registered before its setup starts, so an unsubscribe that
 * arrives meanwhile finds it and an unsubscribe of another subscriber does not stop a scan it needs.
 */
class SubscriptionTable {
    #entries;
    #complete = new WeakSet();
    constructor(entries) {
        this.#entries = entries;
    }
    /** Registers `entry` under `key`, in place of the subscription registered there. */
    begin(key, entry) {
        const previous = this.#entries.get(key);
        this.#entries.set(key, entry);
        const isCurrent = () => this.#entries.get(key) === entry;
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
                }
                else {
                    this.#entries.delete(key);
                }
            },
        };
    }
}
exports.SubscriptionTable = SubscriptionTable;
//# sourceMappingURL=subscription-table.js.map