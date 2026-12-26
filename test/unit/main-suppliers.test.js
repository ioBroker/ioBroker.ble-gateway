// The whole adapter on a fake js-controller: a supplier delivers, subscribers receive.
const { EventEmitter } = require('node:events');
const { expect } = require('chai');

const NS = 'ble-gateway.0';
const GOVEE = '88ec000341c26400';
const IBEACON = '4c000215494e54454c4c495f524f434b535f48575075f2ff0c';
const ADDRESS = 'a4:c1:38:12:34:56';

function ad(type, hex) {
    const data = Buffer.from(hex, 'hex');
    return Buffer.concat([Buffer.from([data.length + 1, type]), data]);
}
const h5075 = (rssi, extra = {}) => ({
    address: ADDRESS,
    rssi,
    data: Buffer.concat([ad(0xff, GOVEE), ad(0xff, IBEACON)]).toString('base64'),
    ...extra,
});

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

describe('suppliers in the adapter', () => {
    let adapter;
    let realCore;
    let realNow;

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
    beforeEach(async () => {
        realNow = Date.now;
        adapter = require(mainPath)({});
        await adapter.options.ready();
    });
    afterEach(() => (Date.now = realNow));

    /** Sends a message to the adapter and returns its answer. */
    async function message(from, command, msg) {
        const callback = {};
        await adapter.options.message({ from: `system.adapter.${from}`, command, message: msg, callback });
        return adapter.sent.find(s => s.callback === callback)?.message;
    }
    const deliver = (from, gatewayId, items) => message(from, 'gateway:advertisements', { gatewayId, items });
    const subscribe = (from, filter) => message(from, 'subscribe', { subscriptionId: 's', filter });
    const packets = to => adapter.sent.filter(s => s.command === 'blePacket' && s.instance === to).map(s => s.message);
    const connected = id => adapter.states.get(`${NS}.gateways.${id}.connected`);

    async function registerApp(id, hello = {}) {
        const answer = await adapter.options.uiClientSubscribe({
            clientId: `client-${id}`,
            message: { from: 'system.adapter.web.0', message: { type: 'radio', data: { id, ...hello } } },
        });
        return items => message('web.0', 'radio:advertisements', { token: answer.token, items });
    }

    it('distributes the packets to all matching subscribers, one per manufacturer data block', async () => {
        await subscribe('ble.0', { macs: [ADDRESS] });
        await subscribe('govee.0', { manufacturerId: 0xec88 });
        await subscribe('beacon.0', { manufacturerId: 0x004c });
        await subscribe('other.0', { manufacturerId: 0x0499 });
        const answer = await deliver('esphome.0', 'proxy-og', [h5075(-67, { addressType: 'unknown' }), {}]);
        expect(answer).to.deep.equal({ ok: true, accepted: 1, rejected: 1 });
        const blocks = to => packets(to).map(p => p.manufacturerData);
        expect(blocks('ble.0')).to.deep.equal([GOVEE, IBEACON]);
        expect(blocks('govee.0')).to.deep.equal([GOVEE]);
        expect(blocks('beacon.0')).to.deep.equal([IBEACON]);
        expect(blocks('other.0')).to.deep.equal([]);
        for (const p of packets('ble.0')) {
            expect(p.radio).to.equal('esphome.0:proxy-og');
            expect(p.addressType).to.equal('unknown');
            expect(p.receivers.map(r => [r.radio, r.rssi])).to.deep.equal([['esphome.0:proxy-og', -67]]);
            expect(p).to.not.have.property('manufacturerDataBlocks');
        }
    });

    it('applies minIntervalMs per address and company id', async () => {
        const start = realNow();
        Date.now = () => start;
        await message('ble.0', 'subscribe', { subscriptionId: 's', filter: { macs: [ADDRESS] }, minIntervalMs: 5000 });
        const block = hex => h5075(-60, { data: ad(0xff, hex).toString('base64') });
        const got = () => packets('ble.0').map(p => p.manufacturerData);
        // as one advertisement, then as advertisement and scan response one after another
        await deliver('esphome.0', 'a', [h5075(-60)]);
        expect(got()).to.deep.equal([GOVEE, IBEACON]);
        Date.now = () => start + 4999;
        await deliver('esphome.0', 'a', [h5075(-60), block(GOVEE), block(IBEACON)]);
        expect(got()).to.have.length(2);
        Date.now = () => start + 5000;
        await deliver('esphome.0', 'a', [block(GOVEE), block(IBEACON)]);
        expect(got()).to.deep.equal([GOVEE, IBEACON, GOVEE, IBEACON]);
        // two blocks of one manufacturer in one advertisement belong together
        const twice = Buffer.concat([ad(0xff, '4c0001'), ad(0xff, '4c0002')]).toString('base64');
        Date.now = () => start + 10000;
        await deliver('esphome.0', 'a', [h5075(-60, { data: twice })]);
        expect(got().slice(4)).to.deep.equal(['4c0001', '4c0002']);
    });

    it('answers an invalid message with a code and a message', async () => {
        const answer = await message('esphome.0', 'gateway:advertisements', { gatewayId: 'a:b', items: [] });
        expect(answer.code).to.equal('INVALID_PAYLOAD');
        expect(answer.error).to.be.a('string');
        expect(adapter.objects.size).to.equal(0);
    });

    it('delivers a packet of two receivers once; the next one names the signal of both', async () => {
        await subscribe('ble.0', { macs: [ADDRESS] });
        await deliver('esphome.0', 'a', [h5075(-80)]);
        await deliver('esphome.0', 'b', [h5075(-50)]);
        expect(packets('ble.0')).to.have.length(2); // measurement and iBeacon
        await deliver('esphome.0', 'a', [h5075(-81)]);
        const second = packets('ble.0')[2];
        expect(second.radio).to.equal('esphome.0:a');
        expect(second.receivers.map(r => [r.radio, r.rssi])).to.deep.equal([
            ['esphome.0:b', -50],
            ['esphome.0:a', -81],
        ]);
        const { gateways } = await message('admin.0', 'getStatus', null);
        expect(gateways.map(g => [g.id, g.advertisements, g.duplicates])).to.deep.equal([
            ['esphome.0:a', 2, 0],
            ['esphome.0:b', 1, 1],
        ]);
    });

    describe('connection indicator with local GATT', () => {
        let scanning;
        let wanted;
        let powered;
        let suspended;
        let peripheral;
        const connection = () => adapter.states.get(`${NS}.info.connection`);
        const count = () => adapter.states.get(`${NS}.info.connections`);

        beforeEach(() => {
            adapter.config.hciDevice = 'auto';
            adapter.resolveController = async () => 0;
            adapter.ensureNoble = async () => {};
            adapter.delay = async () => {};
            scanning = false;
            wanted = false;
            powered = true;
            suspended = false;
            adapter.scanner = {
                isPoweredOn: () => powered,
                getPowerState: () => powered ? 'poweredOn' : 'poweredOff',
                isScanning: () => scanning,
                start: async () => { wanted = true; scanning = !suspended; },
                stop: async () => { wanted = scanning = false; },
                suspend: async () => { suspended = true; scanning = false; },
                resume: async () => { suspended = false; scanning = wanted && powered; },
            };
            peripheral = new EventEmitter();
            peripheral.state = 'disconnected';
            peripheral.connectAsync = async () => { peripheral.state = 'connected'; };
            peripheral.disconnectAsync = async () => { peripheral.state = 'disconnected'; };
            peripheral.discoverAllServicesAndCharacteristicsAsync = async () => ({
                characteristics: [{ uuid: 'fff1', _serviceUuid: 'fff0', properties: ['read'] }],
            });
            adapter.peripherals.set(ADDRESS, { peripheral, lastSeen: Date.now() });
        });
        afterEach(async () => {
            await adapter.gatt.disconnectAll();
            if (adapter.powerLossTimer) {
                adapter.clearTimeout(adapter.powerLossTimer);
            }
        });

        async function connect() {
            const result = await message('easee.0', 'gattConnect', { address: ADDRESS, radio: 'local' });
            expect(result.ok, result.error).to.equal(true);
            return result.connectionId;
        }

        it('turns green for a GATT connection after the last scan subscription is removed', async () => {
            await subscribe('easee.0', { macs: [ADDRESS] });
            expect(connection()).to.equal(true);
            await message('easee.0', 'unsubscribe', { subscriptionId: 's' });
            expect(connection()).to.equal(false);
            expect(scanning).to.equal(false);
            const connectionId = await connect();
            expect(count()).to.equal(1);
            expect(connection()).to.equal(true);
            expect(scanning).to.equal(false);
            // A new scan subscription can disappear again without hiding the established link.
            await subscribe('easee.0', { macs: [ADDRESS] });
            await message('easee.0', 'unsubscribe', { subscriptionId: 's' });
            expect(connection()).to.equal(true);
            await message('easee.0', 'gattDisconnect', { connectionId });
            expect(count()).to.equal(0);
            expect(connection()).to.equal(false);
        });

        it('keeps scan-only status and reports controller power loss even with a tracked GATT link', async () => {
            await subscribe('easee.0', { macs: [ADDRESS] });
            const connectionId = await connect();
            expect(connection()).to.equal(true);
            adapter.handlePowerState('poweredOn');
            powered = false;
            adapter.handlePowerState('poweredOff');
            expect(count()).to.equal(1);
            expect(connection()).to.equal(false);
            powered = true;
            adapter.handlePowerState('poweredOn');
            expect(connection()).to.equal(true);
            await message('easee.0', 'gattDisconnect', { connectionId });
            expect(count()).to.equal(0);
            expect(connection()).to.equal(true);
            await message('easee.0', 'unsubscribe', { subscriptionId: 's' });
            expect(connection()).to.equal(false);
        });
    });

    // With the real scanner: it restarts the scan only after the adapter has handled the power state.
    it('turns the connection indicator green again when a lost controller is back', async () => {
        const noble = new EventEmitter();
        noble._state = 'poweredOff';
        noble.startScanningAsync = async () => {};
        noble.stopScanningAsync = async () => {};
        noble.withBindings = () => noble;
        const setPower = async state => {
            noble._state = state;
            noble.emit('stateChange', state);
            await new Promise(resolve => setTimeout(resolve, 10));
        };
        const noblePath = require.resolve('@stoprocent/noble');
        const realNoble = require.cache[noblePath];
        require.cache[noblePath] = { id: noblePath, loaded: true, exports: noble };
        const connection = () => adapter.states.get(`${NS}.info.connection`);
        try {
            adapter.config.hciDevice = 'auto';
            adapter.resolveController = async () => 0;
            adapter.patchNoble = () => {};
            const subscribed = subscribe('ble.0', { macs: [ADDRESS] });
            await new Promise(resolve => setTimeout(resolve, 10));
            await setPower('poweredOn');
            await subscribed;
            expect(connection()).to.equal(true);
            await setPower('poweredOff');
            expect(connection()).to.equal(false);
            await setPower('poweredOn');
            expect(adapter.scanner.isScanning()).to.equal(true);
            expect(connection()).to.equal(true);
        } finally {
            if (adapter.powerLossTimer) {
                adapter.clearTimeout(adapter.powerLossTimer);
            }
            if (realNoble) {
                require.cache[noblePath] = realNoble;
            } else {
                delete require.cache[noblePath];
            }
        }
    });

    it('writes gateways.<id>.connected without "." and ":" in the id, and info.connection', async () => {
        await deliver('esphome.0', 'proxy-og', []);
        expect([...adapter.objects.keys()]).to.deep.equal([
            'gateways.esphome_0_proxy-og',
            'gateways.esphome_0_proxy-og.connected',
        ]);
        expect(connected('esphome_0_proxy-og')).to.equal(true);
        expect(adapter.states.get(`${NS}.info.connection`)).to.equal(true);
        expect(adapter.states.get(`${NS}.info.radios`)).to.equal(0);
    });

    it('takes a gateway offline after 60 s of silence', async () => {
        const start = realNow();
        Date.now = () => start;
        await deliver('esphome.0', 'proxy-og', []);
        const check = async () => {
            adapter.intervals.find(i => i.ms === 5000).cb();
            await new Promise(resolve => setImmediate(resolve));
        };
        Date.now = () => start + 59999;
        await check();
        expect(connected('esphome_0_proxy-og')).to.equal(true);
        Date.now = () => start + 60000;
        await check();
        expect(connected('esphome_0_proxy-og')).to.equal(false);
        expect(adapter.states.get(`${NS}.info.connection`)).to.equal(false);
        expect(adapter.watched.size).to.equal(0);
    });

    it('takes the gateways of an instance offline when it stops, not when it unsubscribes', async () => {
        await subscribe('esphome.0', { macs: [ADDRESS] });
        await deliver('esphome.0', 'proxy-og', []);
        await message('esphome.0', 'unsubscribe', {});
        expect(connected('esphome_0_proxy-og')).to.equal(true);
        expect([...adapter.watched]).to.deep.equal(['system.adapter.esphome.0.alive']);
        adapter.options.stateChange('system.adapter.esphome.0.alive', { val: false });
        await new Promise(resolve => setImmediate(resolve));
        expect(connected('esphome_0_proxy-og')).to.equal(false);
        expect(adapter.watched.size).to.equal(0);
    });

    it('resets the connected states of the last run', async () => {
        adapter.states.set(`${NS}.gateways.esphome_0_old.connected`, true);
        await adapter.options.ready();
        expect(connected('esphome_0_old')).to.equal(false);
    });

    it('does not reset a gateway that delivers while the adapter starts', async () => {
        adapter.states.set(`${NS}.gateways.esphome_0_proxy-og.connected`, true);
        const getStates = adapter.getStatesAsync.bind(adapter);
        adapter.getStatesAsync = async pattern => {
            const states = await getStates(pattern);
            if (pattern === 'gateways.*.connected') {
                await deliver('esphome.0', 'proxy-og', []);
            }
            return states;
        };
        await adapter.options.ready();
        expect(connected('esphome_0_proxy-og')).to.equal(true);
    });

    describe('own controller', () => {
        const noblePath = require.resolve('@stoprocent/noble');
        let realNoble;
        let realEnv;

        beforeEach(() => {
            realNoble = require.cache[noblePath];
            realEnv = process.env.NOBLE_REPORT_ALL_HCI_EVENTS;
            delete process.env.NOBLE_REPORT_ALL_HCI_EVENTS;
        });
        afterEach(() => {
            delete require.cache[noblePath];
            if (realNoble) {
                require.cache[noblePath] = realNoble;
            }
            delete process.env.NOBLE_REPORT_ALL_HCI_EVENTS;
            if (realEnv !== undefined) {
                process.env.NOBLE_REPORT_ALL_HCI_EVENTS = realEnv;
            }
        });

        it('delivers the measurement of a Govee H5075 whose scan response is an iBeacon', async () => {
            // noble's own code that turns the reports of the controller into advertisements
            const Gap = require('@stoprocent/noble/lib/hci-socket/gap.js');
            const gap = new Gap(new EventEmitter());
            const noble = Object.assign(new EventEmitter(), {
                _state: 'poweredOn',
                startScanningAsync: async () => {},
                stopScanningAsync: async () => {},
            });
            gap.on('discover', (_status, address, addressType, connectable, advertisement, rssi) =>
                noble.emit('discover', { address, addressType, connectable, advertisement, rssi }),
            );
            require.cache[noblePath] = { id: noblePath, loaded: true, exports: { withBindings: () => noble } };
            adapter.config.hciDevice = 0;
            expect(
                (await message('ble.0', 'subscribe', { subscriptionId: 's', filter: {}, minIntervalMs: 5000 })).ok,
            ).to.equal(true);
            for (let i = 0; i < 2; i++) {
                gap.onHciLeAdvertisingReport(0, 0x00, ADDRESS, 'public', ad(0xff, GOVEE), -60);
                gap.onHciLeAdvertisingReport(0, 0x04, ADDRESS, 'public', ad(0xff, IBEACON), -60);
            }
            expect(packets('ble.0').map(p => [p.radio, p.manufacturerData])).to.deep.equal([
                ['local', GOVEE],
                ['local', IBEACON],
            ]);
        });
    });

    describe('remote radios (apps)', () => {
        it('follow the same rule: one packet, the signal of all receivers', async () => {
            await subscribe('ble.0', { macs: [ADDRESS] });
            const tablet = await registerApp('tablet');
            const phone = await registerApp('phone');
            expect(await tablet([h5075(-60)])).to.deep.equal({ ok: true, accepted: 1, rejected: 0 });
            await phone([h5075(-50)]);
            await deliver('esphome.0', 'a', [h5075(-80)]);
            await tablet([h5075(-61)]);
            const got = packets('ble.0');
            expect(got.map(p => p.radio)).to.deep.equal(['tablet', 'tablet', 'tablet', 'tablet']);
            expect(got[2].receivers.map(r => [r.radio, r.rssi])).to.deep.equal([
                ['phone', -50],
                ['tablet', -61],
                ['esphome.0:a', -80],
            ]);
        });

        it('get their copy dropped after a supplier as well', async () => {
            await subscribe('ble.0', { macs: [ADDRESS] });
            const tablet = await registerApp('tablet');
            await deliver('esphome.0', 'a', [h5075(-80)]);
            await tablet([h5075(-60)]);
            expect(packets('ble.0').map(p => p.radio)).to.deep.equal(['esphome.0:a', 'esphome.0:a']);
        });

        it('uses the local controller for targeted GATT discovery and rejects unsupported remote routing', async () => {
            const target = { address: ADDRESS, serviceUuid: 'fff0', characteristicUuids: ['fff1'] };
            expect((await message('ble.0', 'getStatus', {})).features).to.include('gattTargetedDiscovery');
            expect((await message('ble.0', 'gattConnect', target)).error).to.match(/No Bluetooth controller/);
            expect((await message('ble.0', 'gattConnect', { ...target, radio: 'tablet' })).error).to.match(/only on the local controller/);
            adapter.config.hciDevice = 'auto';
            let opened = 0;
            adapter.openController = async () => { opened++; };
            const calls = [];
            adapter.gatt.connect = async (owner, payload) => {
                calls.push({ owner, payload });
                return { connectionId: 'targeted' };
            };
            const answer = await message('ble.0', 'gattConnect', target);
            expect(opened).to.equal(1);
            expect(calls).to.deep.equal([{ owner: 'ble.0', payload: target }]);
            expect(answer).to.include({ ok: true, connectionId: 'targeted', radio: 'local' });
        });

        it('are still awaited for a gattConnect when only a supplier hears the device', async () => {
            await deliver('esphome.0', 'a', [h5075(-50)]);
            const answer = await message('ble.0', 'gattConnect', { address: ADDRESS, discoverTimeoutMs: 20 });
            expect(answer.error).to.equal(`Device ${ADDRESS} not found: no radio that may connect devices heard it`);
            const named = await message('ble.0', 'gattConnect', { address: ADDRESS, radio: 'esphome.0:a' });
            expect(named.error).to.equal('Gateway esphome.0:a does not connect devices');
        });
    });
});
