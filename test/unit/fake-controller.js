// A js-controller just big enough to run the whole adapter in a unit test.
const { EventEmitter } = require('node:events');

const NS = 'ble-gateway.0';

class FakeAdapter extends EventEmitter {
    constructor(options) {
        super();
        this.options = options;
        this.namespace = NS;
        this.config = { hciDevice: 'none' };
        this.logs = [];
        const log = level => m => this.logs.push(`${level}: ${m}`);
        this.log = { info: log('info'), warn: log('warn'), error: log('error'), debug: log('debug') };
        this.states = new Map();
        this.objects = new Map();
        this.watched = new Set();
        this.sent = [];
        this.intervals = [];
    }
    setInterval(cb, ms) {
        this.intervals.push({ cb, ms });
        return this.intervals.length;
    }
    clearInterval() {}
    setTimeout(cb, ms) {
        return setTimeout(cb, ms);
    }
    clearTimeout(t) {
        clearTimeout(t);
    }
    async setStateAsync(id, val) {
        this.states.set(`${NS}.${id}`, val);
    }
    async setForeignStateAsync(id, val) {
        this.states.set(id, val);
    }
    async getStatesAsync(pattern) {
        const re = new RegExp(`^${NS}.${pattern}$`.replace(/\./g, '\\.').replace(/\*/g, '.*'));
        return Object.fromEntries([...this.states].filter(([id]) => re.test(id)).map(([id, val]) => [id, { val }]));
    }
    async extendObjectAsync(id, obj) {
        this.objects.set(id, obj);
    }
    async setObjectNotExistsAsync(id, obj) {
        if (!this.objects.has(id)) {
            this.objects.set(id, obj);
        }
    }
    async getObjectAsync(id) {
        return this.objects.get(id);
    }
    async subscribeStatesAsync() {}
    async getForeignStateAsync() {
        return { val: true };
    }
    async subscribeForeignStatesAsync(id) {
        this.watched.add(id);
    }
    async unsubscribeForeignStatesAsync(id) {
        this.watched.delete(id);
    }
    async sendToUI() {}
    sendTo(instance, command, message, callback) {
        this.sent.push({ instance, command, message, callback });
    }
}

const corePath = require.resolve('@iobroker/adapter-core');
const mainPath = require.resolve('../../build/main');

/** Call it in a describe(). Returns a function that starts the adapter. */
function useFakeController() {
    let realCore;
    before(() => {
        realCore = require.cache[corePath];
        require.cache[corePath] = { id: corePath, loaded: true, exports: { Adapter: FakeAdapter, EXIT_CODES: {} } };
        delete require.cache[mainPath];
    });
    after(() => {
        delete require.cache[mainPath];
        delete require.cache[corePath];
        if (realCore) {
            require.cache[corePath] = realCore;
        }
    });
    return async () => {
        const adapter = require(mainPath)({});
        adapter.useIsolatedController = () => false; // fake in-process Noble fixture
        await adapter.options.ready();
        return adapter;
    };
}

module.exports = { useFakeController };
