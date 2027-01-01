const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { pairLocalBluez, assertBluezControllerIdle } = require('../../build/lib/bluez-pair');

const ADDRESS = 'aa:bb:cc:dd:ee:ff';
const ADAPTER = '/org/bluez/hci0';
const DEVICE = `${ADAPTER}/dev_AA_BB_CC_DD_EE_FF`;
const A = 'org.bluez.Adapter1';
const D = 'org.bluez.Device1';
const M = 'org.freedesktop.DBus.ObjectManager';
const P = 'org.freedesktop.DBus.Properties';

function harness({ paired = false, bonded = false, pairable = true, discover = false, externalConnected = false } = {}) {
    const calls = [];
    const variant = (signature, value) => ({ signature, value });
    const adapterProps = {
        Address: variant('s', '01:02:03:04:05:06'),
        Powered: variant('b', true),
        Discovering: variant('b', discover),
        Pairable: variant('b', pairable),
        PairableTimeout: variant('u', 0),
    };
    const deviceProps = {
        Address: variant('s', ADDRESS.toUpperCase()),
        Adapter: variant('o', ADAPTER),
        Name: variant('s', 'Sensor'),
        Paired: variant('b', paired),
        Bonded: variant('b', bonded),
        Connected: variant('b', false),
    };
    const objects = { [ADAPTER]: { [A]: adapterProps }, [DEVICE]: { [D]: deviceProps } };
    if (externalConnected) {
        objects[`${ADAPTER}/dev_00_00_00_00_00_01`] = { [D]: { Connected: variant('b', true) } };
    }
    const bus = new EventEmitter();
    let agent;
    const freshReport = () => bus.emit('message', {
        sender: ':1.23', path: DEVICE, interface: P, member: 'PropertiesChanged',
        body: [D, { RSSI: variant('n', -42) }, []],
    });
    const interfaces = {
        [M]: { GetManagedObjects: async () => objects },
        [A]: {
            SetDiscoveryFilter: async () => calls.push('filter'),
            StartDiscovery: async () => { calls.push('scan'); freshReport(); },
            StopDiscovery: async () => calls.push('scan-stop'),
        },
        [D]: {
            Pair: async () => {
                calls.push('pair');
                agent.RequestConfirmation(DEVICE, 123456);
                assert.throws(() => agent.RequestConfirmation(`${ADAPTER}/dev_00_00_00_00_00_01`, 123456));
                assert.throws(() => agent.AuthorizeService());
                deviceProps.Paired.value = true;
                deviceProps.Bonded.value = true;
                deviceProps.Connected.value = true;
            },
            Disconnect: async () => { calls.push('disconnect'); deviceProps.Connected.value = false; },
            CancelPairing: async () => calls.push('cancel'),
        },
        'org.bluez.AgentManager1': {
            RegisterAgent: async (_, capability) => calls.push(`register:${capability}`),
            UnregisterAgent: async () => calls.push('unregister'),
        },
        [P]: {
            Get: async (_, key) => adapterProps[key],
            Set: async (_, key, v) => { calls.push(`${key}:${v.value}`); adapterProps[key] = v; },
        },
    };
    bus.call = async msg => {
        if (msg.member === 'GetNameOwner') return { body: [':1.23'] };
        if (discover && msg.member === 'AddMatch' && msg.body[0].includes('PropertiesChanged')) freshReport();
        return {};
    };
    bus.getProxyObject = async (owner, _) => {
        assert.equal(owner, ':1.23');
        return { getInterface: iface => interfaces[iface] };
    };
    bus.export = (_, instance) => { agent = instance; };
    bus.disconnect = () => calls.push('bus-close');
    const factory = () => ({
        systemBus: () => bus,
        Variant: class { constructor(signature, v) { this.signature = signature; this.value = v; } },
        Message: class { constructor(opts) { Object.assign(this, opts); } },
        DBusError: Error,
        interface: { Interface: class { static configureMembers() {} } },
    });
    return { calls, factory, deviceProps, adapterProps, interfaces, objects };
}

describe('scoped BlueZ pairing in maintenance mode', function () {
    this.timeout(10000);
    it('pairs a freshly seen device, disconnects only its own link and closes agent', async () => {
        const { calls, factory } = harness();
        assert.deepEqual(await pairLocalBluez(0, ADDRESS, { name: 'Sensor' }, factory), {
            paired: true, bonded: true, newlyBonded: true,
        });
        assert.deepEqual(calls, ['filter', 'scan', 'scan-stop', 'register:NoInputNoOutput', 'pair', 'disconnect', 'unregister', 'bus-close']);
    });
    it('leaves existing bonds and partial bonds untouched', async () => {
        for (const bonded of [true, false]) {
            const { calls, factory } = harness({ paired: true, bonded });
            assert.deepEqual(await pairLocalBluez(0, ADDRESS, {}, factory), { paired: true, bonded, newlyBonded: false });
            assert.deepEqual(calls, ['bus-close']);
        }
    });
    it('rejects a controller with another connected BlueZ device', async () => {
        const { calls, factory } = harness({ externalConnected: true });
        await assert.rejects(pairLocalBluez(0, ADDRESS, {}, factory), { code: 'BONDING_BUSY', resumeDeferred: true });
        assert.deepEqual(calls, ['bus-close']);
    });
    it('refuses mismatched device name', async () => {
        const { calls, factory } = harness();
        await assert.rejects(pairLocalBluez(0, ADDRESS, { name: 'Other' }, factory), { code: 'BONDING_UNAVAILABLE' });
        assert.deepEqual(calls, ['bus-close']);
    });
    it('rejects existing discovery session without touching its scan filter', async () => {
        const { calls, factory } = harness({ discover: true });
        await assert.rejects(pairLocalBluez(0, ADDRESS, {}, factory), { code: 'BONDING_BUSY', resumeDeferred: true });
        assert.equal(calls.includes('scan'), false);
        assert.equal(calls.includes('filter'), false);
        assert.equal(calls.includes('scan-stop'), false);
    });
    it('requires explicit permission for bounded temporary pairable mode', async () => {
        const { calls, factory, adapterProps } = harness({ pairable: false });
        await assert.rejects(pairLocalBluez(0, ADDRESS, {}, factory), { code: 'BONDING_PAIRABLE_DISABLED' });
        assert.equal(calls.includes('pair'), false);
        assert.equal(calls.some(c => c.startsWith('Pairable')), false);
        const result = await pairLocalBluez(0, ADDRESS, { allowTemporaryPairable: true }, factory);
        assert.equal(result.newlyBonded, true);
        assert.equal(adapterProps.Pairable.value, false);
        assert.equal(adapterProps.PairableTimeout.value, 0);
        assert.deepEqual(calls.filter(c => c.startsWith('Pairable')), [
            'PairableTimeout:45', 'Pairable:true', 'Pairable:false', 'PairableTimeout:0',
        ]);
    });
    it('fails closed if the pairing link cannot be disconnected', async () => {
        const { calls, factory, interfaces } = harness();
        interfaces[D].Disconnect = async () => { throw Error('disconnect failed'); };
        await assert.rejects(pairLocalBluez(0, ADDRESS, {}, factory), { code: 'BONDING_RECOVERY_REQUIRED' });
        assert.equal(calls.includes('unregister'), true);
        assert.equal(calls.includes('bus-close'), true);
    });
    it('does not cancel a definitively rejected Pair from the same BlueZ server', async () => {
        const { calls, factory, interfaces } = harness();
        const privateDetail = 'PRIVATE-SENSOR-aa:bb:cc:dd:ee:ff';
        const events = [];
        interfaces[D].Pair = async () => {
            calls.push('pair');
            throw Object.assign(new Error(`Authentication failed for ${privateDetail}`), {
                name: 'DBusError', type: 'org.bluez.Error.AuthenticationFailed', reply: {sender: ':1.23'},
            });
        };
        interfaces[D].CancelPairing = async () => { throw new Error('CancelPairing must not be called'); };
        await assert.rejects(pairLocalBluez(0, ADDRESS, { diagnostic: e => events.push(e) }, factory), { code: 'BONDING_FAILED' });
        assert.ok(!calls.includes('cancel'));
        assert.ok(calls.includes('unregister'));
        assert.ok(calls.includes('bus-close'));
        assert.ok(events.some(e => e.stage === 'pair' && e.state === 'failed' && e.dbusError === 'org.bluez.Error.AuthenticationFailed'));
        assert.ok(events.some(e => e.stage === 'cleanupIdle' && e.state === 'completed'));
        assert.ok(!JSON.stringify(events).includes(privateDetail));
        assert.ok(!JSON.stringify(events).includes(ADDRESS));
    });

    it('cancels after an unverified Pair failure, tolerates only a proven no-pairing reply with final idle verification', async () => {
        const { calls, factory, interfaces } = harness();
        interfaces[D].Pair = async () => { throw Error('local transport failure'); };
        interfaces[D].CancelPairing = async () => {
            calls.push('cancel');
            throw Object.assign(new Error('No pairing in progress'), {
                name: 'DBusError', type: 'org.bluez.Error.DoesNotExist', text: 'No pairing in progress', reply: {sender: ':1.23'},
            });
        };
        await assert.rejects(pairLocalBluez(0, ADDRESS, {}, factory), { code: 'BONDING_FAILED' });
        assert.ok(calls.includes('cancel'));
    });

    it('does not cancel another pairing reported as already in progress', async () => {
        const { calls, factory, interfaces } = harness();
        interfaces[D].Pair = async () => {
            throw Object.assign(new Error('already in progress'), {
                name: 'DBusError', type: 'org.bluez.Error.InProgress', reply: {sender: ':1.23'},
            });
        };
        await assert.rejects(pairLocalBluez(0, ADDRESS, {}, factory), { code: 'BONDING_RECOVERY_REQUIRED' });
        assert.ok(!calls.includes('cancel'));
    });

    it('waits briefly for asynchronous read-only idle publication after its discovery stops', async () => {
        const { factory, interfaces, adapterProps } = harness();
        const oldStop = interfaces[A].StopDiscovery;
        interfaces[A].StopDiscovery = async () => {
            await oldStop();
            adapterProps.Discovering.value = true;
            setTimeout(() => { adapterProps.Discovering.value = false; }, 200);
        };
        const result = await pairLocalBluez(0, ADDRESS, {}, factory);
        assert.equal(result.newlyBonded, true);
    });

    it('logs original pair failure and specific cleanup failure separately without arbitrary message contents', async () => {
        const { factory, interfaces } = harness();
        const events = [];
        interfaces[D].Pair = async () => { throw Error('PRIVATE-SENSOR transport failure'); };
        interfaces[D].CancelPairing = async () => { throw Error('Operation not permitted PRIVATE-SENSOR'); };
        await assert.rejects(pairLocalBluez(0, ADDRESS, {diagnostic: e => events.push(e)}, factory), {code: 'BONDING_RECOVERY_REQUIRED'});
        assert.ok(events.some(e => e.stage === 'pair' && e.state === 'failed'));
        assert.ok(events.some(e => e.stage === 'cancelPairing' && e.state === 'failed' && e.detail === 'operation not permitted'));
        assert.ok(!JSON.stringify(events).includes('PRIVATE-SENSOR'));
    });

    it('reports the verified bond even when another BlueZ scan or connection starts after Pair', async () => {
        for (const kind of ['discovery', 'connection']) {
            const { calls, factory, interfaces, adapterProps, objects } = harness();
            const foreignPath = `${ADAPTER}/dev_00_00_00_00_00_01`;
            const pair = interfaces[D].Pair;
            interfaces[D].Pair = async () => {
                await pair();
                if (kind === 'discovery') adapterProps.Discovering.value = true;
                else objects[foreignPath] = {[D]: {Connected: {value: true}}};
            };
            assert.deepEqual(await pairLocalBluez(0, ADDRESS, {}, factory), {
                paired: true, bonded: true, newlyBonded: true, resumeDeferred: true,
            });
            assert.equal(calls.filter(c => c === 'disconnect').length, 1);
            assert.equal(calls.filter(c => c === 'scan-stop').length, 1);
            assert.ok(calls.includes('unregister'));
            if (kind === 'connection') assert.equal(objects[foreignPath][D].Connected.value, true);
            else assert.equal(adapterProps.Discovering.value, true);
        }
    });

    it('treats a new connection to the bonded target after verified own disconnect as external activity', async () => {
        const { calls, factory, interfaces, deviceProps } = harness();
        const unregister = interfaces['org.bluez.AgentManager1'].UnregisterAgent;
        interfaces['org.bluez.AgentManager1'].UnregisterAgent = async () => {
            await unregister();
            // Pair and its disconnect already completed; the link now belongs to another client.
            deviceProps.Connected.value = true;
        };
        assert.deepEqual(await pairLocalBluez(0, ADDRESS, {}, factory), {
            paired: true, bonded: true, newlyBonded: true, resumeDeferred: true,
        });
        assert.equal(calls.filter(c => c === 'disconnect').length, 1);
        assert.equal(deviceProps.Connected.value, true);
        await assert.rejects(assertBluezControllerIdle(0, factory), {code: 'BONDING_BUSY'});
        deviceProps.Connected.value = false;
        await assertBluezControllerIdle(0, factory);
    });

    it('returns the original failed Pair with deferred resume after a clean teardown and external discovery', async () => {
        const { calls, factory, interfaces, adapterProps } = harness();
        interfaces[D].Pair = async () => {
            adapterProps.Discovering.value = true;
            throw Object.assign(new Error('authentication failed'), {type: 'org.bluez.Error.AuthenticationFailed', reply: {sender: ':1.23'}});
        };
        await assert.rejects(pairLocalBluez(0, ADDRESS, {}, factory), {code: 'BONDING_FAILED', resumeDeferred: true});
        assert.equal(calls.includes('cancel'), false);
        assert.equal(calls.includes('disconnect'), false);
        assert.ok(calls.includes('unregister'));
    });

    it('does not reclassify own cleanup failure or unknown target link as external activity', async () => {
        for (const kind of ['disconnect', 'unregister', 'unknown-target']) {
            const { factory, interfaces, adapterProps, deviceProps } = harness();
            const pair = interfaces[D].Pair;
            interfaces[D].Pair = async () => {
                await pair();
                adapterProps.Discovering.value = true;
                if (kind === 'unknown-target') delete deviceProps.Connected;
            };
            if (kind === 'disconnect') {
                interfaces[D].Disconnect = async () => { deviceProps.Connected.value = false; throw Error('own disconnect failed'); };
            }
            if (kind === 'unregister') {
                interfaces['org.bluez.AgentManager1'].UnregisterAgent = async () => { throw Error('agent cleanup failed'); };
            }
            await assert.rejects(pairLocalBluez(0, ADDRESS, {}, factory), error => {
                assert.equal(error.code, 'BONDING_RECOVERY_REQUIRED');
                assert.notEqual(error.resumeDeferred, true);
                return true;
            });
        }
    });

    it('checks the exact controller identity and refuses unknown activity status on read-only resume', async () => {
        const { factory, adapterProps } = harness();
        assert.equal(await assertBluezControllerIdle(0, factory), '01:02:03:04:05:06');
        await assert.rejects(assertBluezControllerIdle(0, factory, undefined, '11:12:13:14:15:16'), {code: 'BONDING_UNAVAILABLE'});
        delete adapterProps.Discovering;
        await assert.rejects(assertBluezControllerIdle(0, factory), {code: 'BONDING_UNAVAILABLE'});
    });

    it('never overwrites pairing settings changed externally during pairing', async () => {
        const { calls, factory, interfaces, adapterProps } = harness({ pairable: false });
        const originalPair = interfaces[D].Pair;
        interfaces[D].Pair = async () => {
            await originalPair();
            adapterProps.PairableTimeout.value = 90;
        };
        await assert.rejects(pairLocalBluez(0, ADDRESS, { allowTemporaryPairable: true }, factory), {
            code: 'BONDING_RECOVERY_REQUIRED',
        });
        assert.equal(adapterProps.PairableTimeout.value, 90);
        assert.equal(calls.includes('PairableTimeout:0'), false);
    });
    it('rejects pre-cancelled and invalid requests without opening the bus', async () => {
        const aborter = new AbortController();
        aborter.abort();
        const never = () => { throw Error('D-Bus should not open'); };
        await assert.rejects(pairLocalBluez(0, ADDRESS, { signal: aborter.signal }, never), {
            code: 'BONDING_CANCELLED',
        });
        await assert.rejects(pairLocalBluez(0, 'not a MAC address', {}, never), {
            code: 'INVALID_ADDRESS',
        });
    });

    it('read-only preflight detects another scanner or connection before handover', async () => {
        for (const options of [{ discover: true }, { externalConnected: true }, {}]) {
            const { calls, factory } = harness(options);
            if (Object.keys(options).length) {
                await assert.rejects(assertBluezControllerIdle(0, factory), { code: 'BONDING_BUSY' });
            } else {
                await assertBluezControllerIdle(0, factory);
            }
            assert.deepEqual(calls, ['bus-close']);
        }
    });

});
