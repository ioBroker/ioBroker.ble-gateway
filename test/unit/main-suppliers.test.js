// The whole adapter on a fake js-controller: a supplier delivers, subscribers receive.
const { EventEmitter } = require('node:events');
const { expect } = require('chai');
const { useFakeController } = require('./fake-controller');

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

describe('suppliers in the adapter', () => {
    const createAdapter = useFakeController();
    let adapter;
    let realNow;

    beforeEach(async () => {
        realNow = Date.now;
        adapter = await createAdapter();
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

    it('never pairs a device on behalf of a client or claims local bonding status without a controller', async () => {
        expect((await message('client.0', 'getStatus', {})).features).not.to.include('gattBonding');
        expect((await message('client.0', 'getStatus', {})).features).not.to.include('gattBondingStatus');
        expect((await message('client.0', 'gattBondingStatus', { address: ADDRESS })).code).to.equal('BONDING_UNAVAILABLE');
        expect((await message('client.0', 'gattBond', { address: ADDRESS, confirm: true })).code).to.equal('BONDING_UNAVAILABLE');
    });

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

    it('uses the existing in-process controller path unless Linux bonding is explicitly enabled', async () => {
        const statusModule = require('../../build/lib/bonding-status');
        const originalStatus = statusModule.bondingStatus;
        const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
        const originalChannel = process.env.HCI_CHANNEL_USER;
        const originalReportAll = process.env.NOBLE_REPORT_ALL_HCI_EVENTS;
        const noblePath = require.resolve('@stoprocent/noble');
        const originalNoble = require.cache[noblePath];
        try {
            Object.defineProperty(process, 'platform', {value: 'linux', configurable: true});
            delete process.env.HCI_CHANNEL_USER;
            delete adapter.useIsolatedController; // exercise the actual method, not the fixture shim
            adapter.config.hciDevice = 0;
            let calls = 0;
            statusModule.bondingStatus = async () => {calls++; return {ok: true, paired: false, bonded: false};};
            for (const value of [undefined, false, 'true', 1]) {
                adapter.config.enableBonding = value;
                expect(adapter.useIsolatedController()).to.equal(false);
                expect((await message('client.0', 'getStatus', {})).features).not.to.include('gattBonding');
                expect((await message('client.0', 'getStatus', {})).features).to.include('gattBondingStatus');
                expect((await message('client.0', 'gattBond', {address: ADDRESS, confirm: true})).code).to.equal('BONDING_UNAVAILABLE');
            }
            expect(calls).to.equal(0); // disabled Pair cannot even invoke BlueZ status
            const nativeFixture = new EventEmitter();
            nativeFixture.state = 'poweredOn';
            let inProcess = 0;
            require.cache[noblePath] = {id: noblePath, loaded: true, exports: {
                withBindings: (binding, options) => {
                    expect(binding).to.equal('hci');
                    expect(options.deviceId).to.equal(0);
                    inProcess++;
                    return nativeFixture;
                },
            }};
            adapter.patchNoble = () => {};
            adapter.openIsolatedController = async () => {throw Error('disabled opt-in must not open a worker');};
            delete adapter.config.enableBonding;
            await adapter.ensureNoble(0);
            expect(inProcess).to.equal(1);
            expect(adapter.noble).to.equal(nativeFixture);
            expect(adapter.rawWorker).to.equal(undefined);
            expect(await message('client.0', 'gattBondingStatus', {address: ADDRESS})).to.deep.equal({ok: true, paired: false, bonded: false});
            expect(calls).to.equal(1);
            adapter.config.enableBonding = true;
            expect(adapter.useIsolatedController()).to.equal(true);
            adapter.config.hciDevice = 'none';
            expect(adapter.useIsolatedController()).to.equal(false);
            adapter.config.hciDevice = 0;
            process.env.HCI_CHANNEL_USER = '1';
            expect(adapter.useIsolatedController()).to.equal(false);
            delete process.env.HCI_CHANNEL_USER;
            Object.defineProperty(process, 'platform', {value: 'darwin', configurable: true});
            expect(adapter.useIsolatedController()).to.equal(false);
        } finally {
            statusModule.bondingStatus = originalStatus;
            Object.defineProperty(process, 'platform', originalPlatform);
            if (originalChannel === undefined) delete process.env.HCI_CHANNEL_USER;
            else process.env.HCI_CHANNEL_USER = originalChannel;
            if (originalReportAll === undefined) delete process.env.NOBLE_REPORT_ALL_HCI_EVENTS;
            else process.env.NOBLE_REPORT_ALL_HCI_EVENTS = originalReportAll;
            if (originalNoble) require.cache[noblePath] = originalNoble;
            else delete require.cache[noblePath];
        }
    });

    describe('explicit local controller bonding handover', () => {
        const bluez = require('../../build/lib/bluez-pair');
        const statusModule = require('../../build/lib/bonding-status');
        let originalPair;
        let originalPreflight;
        let originalStatus;
        let worker;
        let steps;
        let scanning;
        let releasePair;
        const request = {address: ADDRESS, name: 'Fixture', confirm: true, allowTemporaryPairable: true};

        beforeEach(async () => {
            originalPair = bluez.pairLocalBluez;
            originalPreflight = bluez.assertBluezControllerIdle;
            originalStatus = statusModule.bondingStatus;
            steps = [];
            releasePair = undefined;
            scanning = true;
            adapter.config.hciDevice = 0;
            adapter.config.enableBonding = true;
            adapter.canBond = () => true;
            adapter.useIsolatedController = () => true;
            adapter.currentHci = 0;
            worker = {
                size: 0,
                list: () => [],
                hasOwner: () => false,
                isHoldingScan: () => false,
                isPoweredOn: () => true,
                getPowerState: () => 'poweredOn',
                isScanning: () => scanning,
                start: async () => { scanning = true; steps.push('scan'); },
                stop: async () => { scanning = false; },
                prepareBonding: async () => { scanning = false; steps.push('release'); },
                open: async () => { steps.push('open'); },
                dropOwner: async () => 0,
                disconnectAll: async () => {},
                shutdown: async () => {},
            };
            adapter.noble = adapter.rawWorker = adapter.scanner = adapter.gatt = worker;
            statusModule.bondingStatus = async () => ({ok: true, paired: false, bonded: false});
            bluez.assertBluezControllerIdle = async () => { steps.push('preflight'); return '01:02:03:04:05:06'; };
            bluez.pairLocalBluez = async (hci, address, options) => {
                expect(hci).to.equal(0);
                expect(address).to.equal(ADDRESS);
                expect(options.name).to.equal('Fixture');
                expect(options.allowTemporaryPairable).to.equal(true);
                steps.push('pair');
                return {paired: true, bonded: true, newlyBonded: true};
            };
            await subscribe('owner.0', {macs: [ADDRESS]});
            adapter.handleAdvertisement({address: ADDRESS, addressType: 'public', rssi: -50, localName: 'Fixture', connectable: true});
            steps.length = 0;
        });
        afterEach(() => {
            bluez.pairLocalBluez = originalPair;
            bluez.assertBluezControllerIdle = originalPreflight;
            statusModule.bondingStatus = originalStatus;
            releasePair?.();
            adapter.cancelRawResume();
        });

        it('returns existing bonds without releasing other GATT work or scan subscriptions', async () => {
            worker.size = 1;
            statusModule.bondingStatus = async () => ({ok: true, paired: true, bonded: true});
            expect(await message('owner.0', 'gattBond', request)).to.deep.equal({
                ok: true, paired: true, bonded: true, newlyBonded: false,
            });
            expect(steps).to.deep.equal([]);
            expect(scanning).to.equal(true);
        });
        it('requires recent evidence from the same owner and explicit confirmation', async () => {
            expect((await message('other.0', 'gattBond', request)).code).to.equal('BONDING_NOT_AUTHORIZED');
            expect((await message('owner.0', 'gattBond', {...request, confirm: false})).code).to.equal('BONDING_NOT_AUTHORIZED');
            expect(steps).to.deep.equal([]);
        });
        it('preserves active GATT and external BlueZ discovery', async () => {
            worker.size = 1;
            expect((await message('owner.0', 'gattBond', request)).code).to.equal('BONDING_BUSY');
            expect(scanning).to.equal(true);
            expect(steps).to.deep.equal([]);
            worker.size = 0;
            bluez.assertBluezControllerIdle = async () => { throw Object.assign(new Error('external discovery'), {code: 'BONDING_BUSY'}); };
            expect((await message('owner.0', 'gattBond', request)).code).to.equal('BONDING_BUSY');
            expect(scanning).to.equal(true);
            expect(steps).to.deep.equal([]);
        });
        it('pairs only after releasing the worker, resumes existing subscriptions and keeps later ones', async () => {
            // A nameless packet does not discard fresh exact-name evidence.
            adapter.handleAdvertisement({address: ADDRESS, addressType: 'public', rssi: -51, connectable: true});
            bluez.pairLocalBluez = async () => {
                steps.push('pair');
                await new Promise(resolve => { releasePair = resolve; });
                return {paired: true, bonded: true, newlyBonded: true};
            };
            const pairing = message('owner.0', 'gattBond', request);
            while (!releasePair) await new Promise(resolve => setImmediate(resolve));
            expect(steps).to.deep.equal(['preflight', 'release', 'pair']);
            const late = subscribe('late.0', {macs: [ADDRESS]});
            const cancelled = subscribe('cancel.0', {macs: [ADDRESS]});
            await message('cancel.0', 'unsubscribe', {subscriptionId: 's'});
            // Supplier/radio routing remains available during the local pause.
            await deliver('esphome.0', 'external', [h5075(-50)]);
            releasePair();
            expect((await pairing).newlyBonded).to.equal(true);
            expect((await late).ok).to.equal(true);
            expect((await cancelled).error).to.include('Unsubscribed');
            expect(steps.slice(0, 6)).to.deep.equal(['preflight', 'release', 'pair', 'preflight', 'open', 'scan']);
            expect(adapter.subscriptions.has('owner.0::s')).to.equal(true);
            expect(adapter.subscriptions.has('late.0::s')).to.equal(true);
            expect(adapter.subscriptions.has('cancel.0::s')).to.equal(false);
        });
        it('blocks only an exact target with remote work already queued/in progress', async () => {
            adapter.radioGatt.connecting.add(ADDRESS);
            expect((await message('owner.0', 'gattBond', request)).code).to.equal('BONDING_BUSY');
            expect(steps).to.deep.equal([]);
            adapter.radioGatt.connecting.delete(ADDRESS);
            adapter.radioGatt.connecting.add('11:22:33:44:55:66');
            expect((await message('owner.0', 'gattBond', request)).newlyBonded).to.equal(true);
            expect(adapter.radioGatt.connecting.has('11:22:33:44:55:66')).to.equal(true);
        });

        it('finishes remote/supplier cleanup and acknowledges unsubscribe despite local worker rejection', async () => {
            await subscribe('drop.0', {macs: [ADDRESS]});
            await subscribe('unsubscribe.0', {macs: [ADDRESS]});
            await deliver('drop.0', 'supplier', [h5075(-50)]);
            expect(connected('drop_0_supplier')).to.equal(true);
            let finishHandover;
            worker.prepareBonding = async () => {
                await new Promise(resolve => { finishHandover = resolve; });
                scanning = false;
            };
            const pairing = message('owner.0', 'gattBond', request);
            while (!finishHandover) await new Promise(resolve => setImmediate(resolve));
            worker.dropOwner = async () => { throw Object.assign(new Error('preparing'), {code: 'BONDING_BUSY'}); };
            const remoteOwners = [];
            adapter.radioGatt.dropOwner = async owner => { remoteOwners.push(owner); return 1; };
            await adapter.dropClient('drop.0');
            expect(remoteOwners).to.include('drop.0');
            expect(connected('drop_0_supplier')).to.equal(false);
            expect(adapter.watched.has('system.adapter.drop.0.alive')).to.equal(false);
            const unsubscribed = await message('unsubscribe.0', 'unsubscribe', {});
            expect(unsubscribed.error).to.include('unsubscribe cleanup');
            expect(remoteOwners).to.include('unsubscribe.0');
            expect(adapter.watched.has('system.adapter.unsubscribe.0.alive')).to.equal(false);
            expect(adapter.subscriptions.has('owner.0::s')).to.equal(true);
            finishHandover();
            expect((await pairing).newlyBonded).to.equal(true);
        });

        it('permanently blocks automatic recovery after unverified handover, including a pending resolver', async () => {
            let terminations = 0;
            let restarts = 0;
            adapter.terminate = () => { terminations++; };
            worker.silentMs = () => 100000;
            worker.restart = async () => { restarts++; };
            adapter.wasPoweredOn = true;
            adapter.handlePowerState('poweredOff');
            expect(adapter.powerLossTimer).to.not.equal(undefined);
            const pendingRestart = adapter.restartForController('pending controller resolver');
            adapter.markRawRecoveryRequired();
            await pendingRestart;
            expect(adapter.powerLossTimer).to.equal(undefined);
            expect(adapter.controllerRestartPending).to.equal(false);
            adapter.handlePowerState('poweredOn');
            adapter.handlePowerState('poweredOff');
            adapter.checkScanAlive();
            adapter.restartedRefusedScan = true;
            adapter.sawAdvertisement = true;
            adapter.checkScanAlive();
            await adapter.restartForController('unexpected raw worker exit');
            expect(terminations).to.equal(0);
            expect(restarts).to.equal(0);
            expect(adapter.powerLossTimer).to.equal(undefined);
            await adapter.updateConnectionStatus();
            expect(adapter.states.get(`${NS}.info.connection`)).to.equal(false);
        });

        it('does not claim the controller while restart or adapter-list probing is pending', async () => {
            adapter.controllerRestartPending = true;
            expect((await message('owner.0', 'gattBond', request)).code).to.equal('BONDING_BUSY');
            adapter.controllerRestartPending = false;
            adapter.controllerProbePending = 1;
            expect((await message('owner.0', 'gattBond', request)).code).to.equal('BONDING_BUSY');
            expect(steps).to.deep.equal([]);
        });

        describe('deferred resume after verified external BlueZ activity', () => {
            let resumeTimer;
            const busy = () => Object.assign(new Error('external activity'), {code: 'BONDING_BUSY'});
            const defer = async (failure = false) => {
                bluez.pairLocalBluez = async () => {
                    steps.push('pair');
                    if (failure) throw Object.assign(new Error('pair failed'), {code: 'BONDING_FAILED', resumeDeferred: true});
                    return {paired: true, bonded: true, newlyBonded: true, resumeDeferred: true};
                };
                return message('owner.0', 'gattBond', request);
            };
            const tick = async () => {
                const next = resumeTimer;
                expect(next).to.not.equal(undefined);
                resumeTimer = undefined;
                next();
                await adapter.rawResumeTask;
            };
            beforeEach(() => {
                resumeTimer = undefined;
                adapter.delay = async () => {}; // fake js-controller delay for the remote-only diagnostic
                const originalSetTimeout = adapter.setTimeout.bind(adapter);
                const originalClearTimeout = adapter.clearTimeout.bind(adapter);
                const timer = {};
                adapter.setTimeout = (cb, ms) => {
                    if (ms === 2000) {
                        expect(resumeTimer).to.equal(undefined);
                        resumeTimer = cb;
                        return timer;
                    }
                    return originalSetTimeout(cb, ms);
                };
                adapter.clearTimeout = value => {
                    if (value === timer) resumeTimer = undefined;
                    else originalClearTimeout(value);
                };
            });
            it('successfully reports a new bond and retries read-only during 3 or 10 second foreign activity', async () => {
                for (const busyPolls of [1, 4]) {
                    if (busyPolls > 1) {
                        await message('owner.0', 'unsubscribe', {subscriptionId: 's'});
                        await subscribe('owner.0', {macs: [ADDRESS]});
                        adapter.handleAdvertisement({address: ADDRESS, addressType: 'public', rssi: -50, localName: 'Fixture', connectable: true});
                        bluez.assertBluezControllerIdle = async () => {steps.push('preflight'); return '01:02:03:04:05:06';};
                        steps.length = 0;
                    }
                    expect(await defer()).to.deep.equal({ok: true, paired: true, bonded: true, newlyBonded: true});
                    expect(steps).to.deep.equal(['preflight', 'release', 'pair']);
                    expect(adapter.states.get(`${NS}.info.connection`)).to.equal(false);
                    bluez.assertBluezControllerIdle = async () => {steps.push('busy-read'); throw busy();};
                    for (let i = 0; i < busyPolls; i++) await tick();
                    expect(steps.filter(s => s === 'busy-read')).to.have.length(busyPolls);
                    expect(steps).not.to.include('open');
                    expect((await subscribe('late.0', {macs: [ADDRESS]})).ok).to.equal(true);
                    await deliver('esphome.0', 'foreign', [h5075(-50)]);
                    expect(packets('late.0')).not.to.be.empty;
                    expect((await message('owner.0', 'gattConnect', {address: ADDRESS, radio: 'local'})).code).to.equal('BONDING_BUSY');
                    const remoteAddress = '11:22:33:44:55:66';
                    await registerApp('remote', {gatt: true, key: 'synthetic-radio-key-1234'});
                    adapter.gattAllowed.add('remote');
                    adapter.radioGatt.connect = async (_owner, radio, payload) => {
                        expect(radio.id).to.equal('remote');
                        expect(payload.address).to.equal(remoteAddress);
                        return {connectionId: 'remote-fixture', address: remoteAddress, radio: 'remote', characteristics: [], mtu: 23};
                    };
                    expect((await message('owner.0', 'gattConnect', {address: remoteAddress, radio: 'remote'})).ok).to.equal(true);
                    expect((await message('owner.0', 'scan', {duration: 1})).code).to.equal('BONDING_BUSY');
                    expect(await message('owner.0', 'listHciAdapters', {})).to.deep.equal([]);
                    expect(await message('owner.0', 'scan', {hciDevice: 'none', duration: 1})).to.be.an('array');
                    bluez.assertBluezControllerIdle = async () => {steps.push('idle-read'); return '01:02:03:04:05:06';};
                    await tick();
                    expect(steps.slice(-3)).to.deep.equal(['idle-read', 'open', 'scan']);
                    expect(adapter.rawResumeDeferred).to.equal(undefined);
                    expect(adapter.states.get(`${NS}.info.connection`)).to.equal(true);
                    expect(resumeTimer).to.equal(undefined);
                    expect(adapter.rawRecoveryRequired).to.equal(false);
                }
            });
            it('warns once after five minutes of foreign activity, keeps retrying, and resets after recovery', async () => {
                let now = Date.now();
                Date.now = () => now;
                const warnings = () => adapter.logs.filter(line =>
                    line.startsWith('warn: Local Bluetooth scanning and GATT'));
                for (let episode = 0; episode < 2; episode++) {
                    if (episode > 0) {
                        adapter.handleAdvertisement({address: ADDRESS, addressType: 'public', rssi: -50, localName: 'Fixture', connectable: true});
                    }
                    const start = now;
                    expect((await defer()).ok).to.equal(true);
                    bluez.assertBluezControllerIdle = async () => { throw busy(); };
                    now = start + 299999;
                    await tick();
                    expect(warnings()).to.have.length(episode);
                    now = start + 300000;
                    await tick();
                    expect(warnings()).to.have.length(episode + 1);
                    expect(warnings()[episode]).to.include('external BlueZ discovery or active/unverified connections');
                    now = start + 600000;
                    await tick();
                    expect(warnings()).to.have.length(episode + 1);
                    expect(adapter.rawRecoveryRequired).to.equal(false);
                    bluez.assertBluezControllerIdle = async () => '01:02:03:04:05:06';
                    await tick();
                    expect(adapter.rawResumeDeferred).to.equal(undefined);
                    expect(adapter.states.get(`${NS}.info.connection`)).to.equal(true);
                }
            });
            it('warns about an unverifiable idle status without claiming a foreign connection', async () => {
                const start = Date.now();
                let now = start;
                Date.now = () => now;
                await defer();
                bluez.assertBluezControllerIdle = async () => {
                    throw Object.assign(Error('unknown'), {code: 'BONDING_UNAVAILABLE'});
                };
                now += 300000;
                await tick();
                const warnings = adapter.logs.filter(line => line.startsWith('warn: Local Bluetooth scanning and GATT'));
                expect(warnings).to.have.length(1);
                expect(warnings[0]).to.include('idle status cannot be verified');
                expect(adapter.rawRecoveryRequired).to.equal(false);
                expect(resumeTimer).not.to.equal(undefined);
            });
            it('preserves failed pairing results without leaking internal deferred state, and does not scan after last unsubscribe', async () => {
                expect(await defer(true)).to.deep.equal({error: 'pair failed', code: 'BONDING_FAILED'});
                await message('owner.0', 'unsubscribe', {subscriptionId: 's'});
                expect(adapter.subscriptions.size).to.equal(0);
                await tick();
                expect(steps).to.include('open');
                expect(scanning).to.equal(false);
                expect(adapter.rawResumeDeferred).to.equal(undefined);
            });
            it('does not start scanning when the last subscriber leaves while reopening the worker', async () => {
                await defer();
                let finishOpen;
                worker.open = async () => {steps.push('open'); await new Promise(resolve => {finishOpen = resolve;});};
                const pending = tick();
                while (!finishOpen) await new Promise(resolve => setImmediate(resolve));
                await message('owner.0', 'unsubscribe', {subscriptionId: 's'});
                finishOpen();
                await pending;
                expect(steps).not.to.include('scan');
                expect(scanning).to.equal(false);
                expect(adapter.rawResumeDeferred).to.equal(undefined);
            });
            it('reconciles an unsubscribe racing worker scan start and stops without local scan demand', async () => {
                await defer();
                let finishStart;
                worker.start = async () => { scanning = true; await new Promise(resolve => {finishStart = resolve;}); };
                const pending = tick();
                while (!finishStart) await new Promise(resolve => setImmediate(resolve));
                await message('owner.0', 'unsubscribe', {subscriptionId: 's'});
                finishStart();
                await pending;
                expect(scanning).to.equal(false);
                expect(adapter.rawResumeDeferred).to.equal(undefined);
            });
            it('cancels a pending status read on unload and never opens afterward', async () => {
                await defer();
                let signal;
                bluez.assertBluezControllerIdle = async (_hci, _factory, abortSignal) => {
                    signal = abortSignal;
                    await new Promise(resolve => signal.addEventListener('abort', resolve, {once: true}));
                    throw Error('aborted');
                };
                const pending = tick();
                while (!signal) await new Promise(resolve => setImmediate(resolve));
                await new Promise(resolve => adapter.options.unload(resolve));
                await pending;
                expect(signal.aborted).to.equal(true);
                expect(steps).not.to.include('open');
                expect(resumeTimer).to.equal(undefined);
            });
            it('keeps waiting through temporary BlueZ status errors and quarantines worker reopening failure', async () => {
                await defer();
                bluez.assertBluezControllerIdle = async () => {throw Object.assign(Error('unknown'), {code: 'BONDING_UNAVAILABLE'});};
                await tick();
                expect(steps).not.to.include('open');
                expect(adapter.rawRecoveryRequired).to.equal(false);
                expect(resumeTimer).to.not.equal(undefined);
                bluez.assertBluezControllerIdle = async () => '01:02:03:04:05:06';
                worker.open = async () => {throw Error('worker open failed');};
                await tick();
                expect(adapter.rawRecoveryRequired).to.equal(true);
                expect(resumeTimer).to.equal(undefined);
            });
        });

        it('returns explicit recovery-required on unverified pairing cleanup or raw restart', async () => {
            bluez.pairLocalBluez = async () => {
                throw Object.assign(new Error('cleanup unverified'), {code: 'BONDING_RECOVERY_REQUIRED'});
            };
            expect((await message('owner.0', 'gattBond', request)).code).to.equal('BONDING_RECOVERY_REQUIRED');
            expect(steps).not.to.include('open');
            expect(adapter.rawRecoveryRequired).to.equal(true);
        });
        it('returns an error when the new bond succeeded but worker reopen failed', async () => {
            worker.open = async () => { throw new Error('reopen failed'); };
            expect((await message('owner.0', 'gattBond', request)).code).to.equal('BONDING_RECOVERY_REQUIRED');
            expect(adapter.rawRecoveryRequired).to.equal(true);
        });
        it('cancels the request when its owner dies, without removing another subscriber', async () => {
            await subscribe('other.0', {macs: [ADDRESS]});
            await message('owner.0', 'unsubscribe', {subscriptionId: 's'});
            let signal;
            bluez.pairLocalBluez = async (_hci, _address, options) => {
                signal = options.signal;
                await new Promise(resolve => signal.addEventListener('abort', resolve, {once: true}));
                throw Object.assign(new Error('cancelled'), {code: 'BONDING_CANCELLED'});
            };
            const pairing = message('owner.0', 'gattBond', request);
            while (!signal) await new Promise(resolve => setImmediate(resolve));
            expect(adapter.watched.has('system.adapter.owner.0.alive')).to.equal(true);
            adapter.options.stateChange('system.adapter.owner.0.alive', {val: false});
            expect((await pairing).code).to.equal('BONDING_CANCELLED');
            expect(signal.aborted).to.equal(true);
            expect(adapter.subscriptions.has('other.0::s')).to.equal(true);
            expect(adapter.watched.has('system.adapter.owner.0.alive')).to.equal(false);
        });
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
    describe('scan watchdog', () => {
        let now;
        let scanner;
        let since;
        let restarts;
        let terminated;
        let refused;
        const minutes = n => n * 60000;
        const tick = async ms => {
            // the adapter checks every 30 s
            for (let t = 0; t < ms; t += 30000) {
                now += 30000;
                adapter.checkScanAlive();
                await new Promise(resolve => setImmediate(resolve));
            }
        };
        const heard = () => {
            since = now;
            adapter.handleAdvertisement({ address: ADDRESS, addressType: 'public', rssi: -50 });
        };

        beforeEach(() => {
            now = since = 1000000;
            Date.now = () => now;
            restarts = [];
            terminated = [];
            refused = undefined;
            scanner = {
                silentMs: () => now - since,
                refusedStatus: () => refused,
                restart: async () => {
                    restarts.push((now - 1000000) / 60000);
                    since = now;
                },
            };
            adapter.config.hciDevice = 0;
            adapter.currentHci = 0;
            adapter.scanner = scanner;
            adapter.terminate = reason => terminated.push(reason);
        });
        afterEach(() => (adapter.scanner = undefined));

        it('restarts only the scan, less and less often, when nothing is heard', async () => {
            heard();
            await tick(minutes(61));
            expect(restarts).to.deep.equal([1, 3, 7, 15, 30, 45, 60]);
            expect(terminated).to.deep.equal([]);
            expect(adapter.logs.filter(l => /^(info|warn|error)/.test(l) && /scan/i.test(l))).to.deep.equal([]);
        });

        it('starts with one minute again after an advertisement', async () => {
            await tick(minutes(5));
            expect(restarts).to.deep.equal([1, 3]);
            heard();
            await tick(minutes(1));
            expect(restarts).to.deep.equal([1, 3, 6]);
            expect(terminated).to.deep.equal([]);
        });

        it('restarts the adapter when the controller refuses to scan again after a scan restart', async () => {
            heard();
            refused = 0x0c;
            await tick(minutes(1));
            expect(restarts).to.deep.equal([1]);
            expect(terminated).to.deep.equal([]);
            expect(adapter.logs.at(-1)).to.include('refuses to scan (HCI status 0x0c)');
            await tick(minutes(1));
            expect(terminated).to.deep.equal(['Bluetooth controller hci0 refuses to scan (HCI status 0x0c)']);
        });

        it('does not restart the adapter when the scan restart helped, or the controller has never scanned', async () => {
            heard();
            refused = 0x0c;
            await tick(minutes(1));
            refused = undefined;
            await tick(minutes(10));
            expect(terminated).to.deep.equal([]);
            adapter.sawAdvertisement = false;
            refused = 0x0c;
            await tick(minutes(10));
            expect(terminated).to.deep.equal([]);
        });

        it('gives a refusal long after a silent period its own scan restart first', async () => {
            heard();
            await tick(minutes(3));
            refused = 0x0c;
            await tick(minutes(1));
            expect(restarts).to.deep.equal([1, 3, 4]);
            expect(terminated).to.deep.equal([]);
        });

        it('restarts the adapter when the controller does not answer the scan restart', async () => {
            let answer;
            scanner.restart = () => new Promise(resolve => (answer = resolve));
            scanner.silentMs = () => (answer ? 0 : now - since); // a stopped scan is not silent
            await tick(minutes(1.5));
            expect(terminated).to.deep.equal([]);
            await tick(minutes(0.5));
            expect(terminated).to.deep.equal(['Bluetooth controller hci0 has not answered the scan restart for 60 s']);
            answer();
        });

        it('goes on after a scan restart that failed', async () => {
            scanner.restart = async () => {
                restarts.push(0);
                since = now;
                throw new Error('not powered on');
            };
            await tick(minutes(3));
            expect(restarts).to.have.length(2);
            expect(terminated).to.deep.equal([]);
        });
    });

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

        it('advertises only the released GATT message capability', async () => {
            const status = await message('ble.0', 'getStatus', {});
            expect(status.features).to.deep.equal(['gattWriteAndSubscribe']);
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
