// GattProxy against a simulated noble peripheral.
const { EventEmitter } = require('node:events');
const { expect } = require('chai');
const { GattProxy } = require('../../build/lib/gatt-proxy');
const { RecentMtuRequests } = require('../../build/lib/noble-hci-patch');
const { normalizeUuid } = require('../../build/lib/uuid');

const ADDRESS = 'aa:bb:cc:dd:ee:ff';
const OWNER = 'test.0';

function makeDescriptor(uuid, value) {
    const d = { uuid, value: Buffer.from(value, 'hex'), writes: [] };
    d.readValueAsync = async () => d.value;
    d.writeValueAsync = async data => {
        d.writes.push(data.toString('hex'));
    };
    return d;
}

function makeCharacteristic() {
    const ch = new EventEmitter();
    ch.uuid = 'fff1';
    ch._serviceUuid = 'fff0';
    ch.properties = ['read', 'write', 'writeWithoutResponse', 'notify'];
    ch.calls = [];
    ch.writeResult = () => Promise.resolve();
    ch.writeAsync = (data, withoutResponse) => {
        ch.calls.push(['write', data.toString('hex'), withoutResponse]);
        return ch.writeResult();
    };
    ch.readAsync = async () => Buffer.from('2a', 'hex');
    ch.subscribeAsync = async () => ch.calls.push(['subscribe']);
    ch.unsubscribeAsync = async () => ch.calls.push(['unsubscribe']);
    ch.descriptorList = [makeDescriptor('2902', '0000'), makeDescriptor('101', 'abcd')];
    ch.discoverDescriptorsAsync = async () => {
        ch.calls.push(['discoverDescriptors']);
        return ch.descriptorList;
    };
    return ch;
}

function makePeripheral(linkMtu = 247) {
    const p = new EventEmitter();
    p.id = 'aabbccddeeff';
    p.state = 'disconnected';
    p.connectOptions = [];
    p.ch = makeCharacteristic();
    // noble's HCI Gatt instance of the link
    p.gatt = new EventEmitter();
    p.gatt._mtu = linkMtu;
    p.gatt._characteristics = { fff0: { fff1: { startHandle: 0x0f, valueHandle: 0x10, endHandle: 0x12 } } };
    p._noble = { _bindings: { _gatts: { [p.id]: p.gatt } } };
    p.connectAsync = async options => {
        p.connectOptions.push(options);
        p.state = 'connected';
    };
    p.discoverAllServicesAndCharacteristicsAsync = async () => ({ characteristics: [p.ch] });
    p.disconnectAsync = async () => {
        p.state = 'disconnected';
    };
    return p;
}

// Stands in for the adapter's setTimeout/clearTimeout/delay.
const timers = {
    setTimeout: (cb, ms) => setTimeout(cb, ms),
    clearTimeout: timer => clearTimeout(timer),
    delay: ms => new Promise(resolve => setTimeout(resolve, ms)),
};

function makeProxy(peripheral, hostExtras = {}) {
    const sent = [];
    const host = {
        log: { info() {}, warn() {}, error() {}, debug() {} },
        timers,
        findPeripheral: async () => peripheral,
        suspendScan: async () => {},
        resumeScan: async () => {},
        send: (instance, command, message) => sent.push({ instance, command, message }),
        onChange: () => {},
        ...hostExtras,
    };
    const proxy = new GattProxy(host, { settleMs: 0, releaseDelayMs: 0, maxHoldMs: 0 });
    return { proxy, sent };
}

describe('GATT proxy', () => {
    let peripheral;
    let proxy;
    let sent;

    beforeEach(() => {
        peripheral = makePeripheral();
        ({ proxy, sent } = makeProxy(peripheral));
    });

    afterEach(async () => {
        await proxy.disconnectAll();
    });

    it('returns a full inventory under the original service UUIDs', async () => {
        let discoveryCalls = 0;
        peripheral.discoverAllServicesAndCharacteristicsAsync = async () => {
            discoveryCalls++;
            return { characteristics: [peripheral.ch, { uuid: '2a00', _serviceUuid: '1800', properties: ['read'] }] };
        };
        const result = await proxy.connect(OWNER, { address: ADDRESS, mtu: 333 });
        expect(discoveryCalls).to.equal(1);
        expect(result.characteristics).to.deep.equal([
            { serviceUuid: 'fff0', uuid: 'fff1', properties: ['read', 'write', 'writeWithoutResponse', 'notify'] },
            { serviceUuid: '1800', uuid: '2a00', properties: ['read'] },
        ]);
    });

    describe('late native MTU intent lifecycle', () => {
        let recent;
        beforeEach(() => {
            recent = new RecentMtuRequests();
            ({proxy, sent} = makeProxy(peripheral, {
                rememberRequestedMtu: (address, mtu, ms) => recent.begin(address, mtu, ms),
                clearRequestedMtu: address => recent.clear(address),
            }));
        });

        it('retains the explicit request when native connect rejects and reports an adopted peer MTU', async () => {
            peripheral.connectAsync = async options => {
                expect(options).to.deep.equal({mtu: 333});
                throw new Error('Unknown Connection Identifier (0x2)');
            };
            await proxy.connect(OWNER, {address: ADDRESS, mtu: 333}).then(
                () => { throw new Error('must reject initial connection'); },
                e => expect(e.message).to.include('Unknown Connection Identifier'),
            );
            expect(recent.take(ADDRESS)).to.equal(333); // initial ATT exchange in late link
            peripheral.state = 'connected';
            peripheral.gatt._mtu = 333;
            const result = await proxy.connect(OWNER, {address: ADDRESS, mtu: 333});
            expect(result.mtu).to.equal(333);
            expect(recent.take(ADDRESS)).to.equal(undefined);
        });

        it('clears successful native requests', async () => {
            await proxy.connect(OWNER, {address: ADDRESS, mtu: 333});
            expect(recent.take(ADDRESS)).to.equal(undefined);
        });

        it('clears a previous explicit request before a later default request connects', async () => {
            peripheral.connectAsync = async () => { throw new Error('Disconnected 62'); };
            await proxy.connect(OWNER, {address: ADDRESS, mtu: 333}).catch(() => undefined);
            peripheral.connectAsync = async options => {
                expect(options).to.equal(undefined);
                expect(recent.take(ADDRESS)).to.equal(undefined);
                peripheral.state = 'connected';
            };
            await proxy.connect(OWNER, {address: ADDRESS});
        });
    });

    describe('MTU', () => {
        it('reports the MTU of the link and requests noble’s default without `mtu`', async () => {
            const r = await proxy.connect(OWNER, { address: ADDRESS });
            expect(r.mtu).to.equal(247);
            expect(peripheral.connectOptions).to.deep.equal([undefined]);
        });

        it('requests the given MTU, limited to 23…517', async () => {
            await proxy.connect(OWNER, { address: ADDRESS, mtu: 333 });
            await proxy.disconnectAll();
            await proxy.connect(OWNER, { address: ADDRESS, mtu: 1000 });
            await proxy.disconnectAll();
            await proxy.connect(OWNER, { address: ADDRESS, mtu: '10' });
            expect(peripheral.connectOptions).to.deep.equal([{ mtu: 333 }, { mtu: 517 }, { mtu: 23 }]);
        });

        describe('of an open link that noble adopted', () => {
            let calls;
            beforeEach(() => {
                calls = [];
                peripheral.state = 'connected';
                const { connectAsync, disconnectAsync, discoverAllServicesAndCharacteristicsAsync } = peripheral;
                peripheral.connectAsync = async options => {
                    calls.push('connect');
                    await connectAsync(options);
                    peripheral.gatt._desired_mtu = options?.mtu ?? 256;
                    peripheral.gatt._mtu = Math.min(peripheral.gatt._desired_mtu, peripheral.max ?? 517);
                };
                peripheral.disconnectAsync = async () => {
                    calls.push('disconnect');
                    await disconnectAsync();
                };
                peripheral.discoverAllServicesAndCharacteristicsAsync = async () => {
                    calls.push('discover');
                    peripheral.onDiscover?.();
                    return discoverAllServicesAndCharacteristicsAsync();
                };
            });
            const link = (mtu, desired) => Object.assign(peripheral.gatt, { _mtu: mtu, _desired_mtu: desired });

            it('replaces a link for which noble asked for less than requested', async () => {
                link(256, 256);
                const r = await proxy.connect(OWNER, { address: ADDRESS, mtu: 333 });
                expect(calls).to.deep.equal(['disconnect', 'connect', 'discover']);
                expect(peripheral.connectOptions).to.deep.equal([{ mtu: 333 }]);
                expect(r.mtu).to.equal(333);
                expect(proxy.size).to.equal(1);
            });

            it('replaces it only once and reports what the device accepts', async () => {
                link(256, 256);
                peripheral.max = 300;
                const r = await proxy.connect(OWNER, { address: ADDRESS, mtu: 333 });
                expect(calls).to.deep.equal(['disconnect', 'connect', 'discover']);
                expect(r.mtu).to.equal(300);
            });

            it('waits for a running MTU exchange', async () => {
                link(23, 256);
                peripheral.onDiscover = () => {
                    peripheral.onDiscover = undefined;
                    peripheral.gatt._mtu = 256;
                };
                const r = await proxy.connect(OWNER, { address: ADDRESS, mtu: 333 });
                expect(calls).to.deep.equal(['discover', 'disconnect', 'connect', 'discover']);
                expect(r.mtu).to.equal(333);
            });

            it('keeps the link if the device is the limit, the MTU suffices or none was requested', async () => {
                for (const [mtu, desired, requested] of [[185, 256, 333], [333, 333, 333], [256, 256, 200], [256, 256, undefined]]) {
                    calls.length = 0;
                    peripheral.state = 'connected';
                    link(mtu, desired);
                    const r = await proxy.connect(OWNER, { address: ADDRESS, mtu: requested });
                    expect(calls).to.deep.equal(['discover']);
                    expect(r.mtu).to.equal(mtu);
                    await proxy.disconnectAll();
                }
            });

            it('reports a failed second connect and leaves no connection behind', async () => {
                link(256, 256);
                peripheral.connectAsync = async () => {
                    calls.push('connect');
                    throw new Error('Disconnected 62');
                };
                await proxy.connect(OWNER, { address: ADDRESS, mtu: 333 }).then(
                    () => { throw new Error('must reject'); },
                    e => expect(e.message).to.equal('Disconnected 62'),
                );
                expect(calls).to.deep.equal(['disconnect', 'connect']);
                expect(proxy.size).to.equal(0);
            });
        });

        it('rejects an invalid MTU', async () => {
            let error;
            try {
                await proxy.connect(OWNER, { address: ADDRESS, mtu: 'abc' });
            } catch (e) {
                error = e;
            }
            expect(error?.message).to.match(/Invalid mtu/);
        });

        it('falls back to 23 when noble does not expose the MTU', async () => {
            peripheral._noble = undefined;
            const r = await proxy.connect(OWNER, { address: ADDRESS });
            expect(r.mtu).to.equal(23);
        });

        it('refuses a write without response that does not fit into the MTU', async () => {
            peripheral.gatt._mtu = 23;
            const { connectionId } = await proxy.connect(OWNER, { address: ADDRESS });
            const base = { connectionId, characteristic: 'fff1', withoutResponse: true };
            await proxy.write(OWNER, { ...base, data: '00'.repeat(20) });
            let error;
            try {
                await proxy.write(OWNER, { ...base, data: '00'.repeat(21) });
            } catch (e) {
                error = e;
            }
            expect(error?.message).to.match(/21 bytes do not fit .* max\. 20 bytes/);
            // a write request of that size becomes a long write
            await proxy.write(OWNER, { ...base, withoutResponse: false, data: '00'.repeat(21) });
            expect(peripheral.ch.calls.filter(c => c[0] === 'write')).to.have.length(2);
        });
    });

    describe('ATT errors', () => {
        it('fail the operation at once', async () => {
            const { connectionId } = await proxy.connect(OWNER, { address: ADDRESS });
            peripheral.ch.writeResult = () => {
                setImmediate(() =>
                    peripheral.gatt.emit('attError', ADDRESS, { requestOpcode: 0x12, handle: 0x10, code: 0x0d }),
                );
                return new Promise(() => {}); // noble never reports the failed write
            };
            const started = Date.now();
            let error;
            try {
                await proxy.write(OWNER, { connectionId, characteristic: 'fff1', data: '01' });
            } catch (e) {
                error = e;
            }
            expect(error?.message).to.equal('ATT error 0x0d (invalid attribute value length) on fff1');
            expect(Date.now() - started).to.be.below(1000);
            expect(peripheral.gatt.listenerCount('attError')).to.equal(0);
        });

        it('of other characteristics are ignored', async () => {
            const { connectionId } = await proxy.connect(OWNER, { address: ADDRESS });
            peripheral.ch.writeResult = () =>
                new Promise(resolve => {
                    peripheral.gatt.emit('attError', ADDRESS, { requestOpcode: 0x12, handle: 0x40, code: 0x03 });
                    setImmediate(resolve);
                });
            await proxy.write(OWNER, { connectionId, characteristic: 'fff1', data: '01' });
            expect(peripheral.gatt.listenerCount('attError')).to.equal(0);
        });
        it('reports the original security response on a failed encryption retry', async () => {
            const { connectionId } = await proxy.connect(OWNER, { address: ADDRESS });
            const failure = new Error('Write timed out');
            peripheral.ch.writeResult = async () => {
                peripheral.gatt.emit('attSecurityRequired', ADDRESS, { requestOpcode: 0x12, handle: 0x10, code: 0x05 });
                throw failure;
            };
            let error;
            try {
                await proxy.write(OWNER, { connectionId, characteristic: 'fff1', data: '01' });
            } catch (e) {
                error = e;
            }
            expect(error?.message).to.equal('ATT error 0x05 (insufficient authentication) on fff1');
            expect(error?.cause).to.equal(failure);
            expect(peripheral.gatt.listenerCount('attSecurityRequired')).to.equal(0);
            expect(peripheral.gatt.listenerCount('attSecurityResolved')).to.equal(0);
            expect(peripheral.gatt.listenerCount('attError')).to.equal(0);
        });

        it('does not reject successful operations after an encryption retry', async () => {
            const { connectionId } = await proxy.connect(OWNER, { address: ADDRESS });
            peripheral.ch.writeResult = async () => {
                peripheral.gatt.emit('attSecurityRequired', ADDRESS, { requestOpcode: 0x12, handle: 0x10, code: 0x08 });
            };
            await proxy.write(OWNER, { connectionId, characteristic: 'fff1', data: '01' });
            expect(peripheral.gatt.listenerCount('attSecurityRequired')).to.equal(0);
        });

        for (const resolved of [true, false]) {
            it(`does not mask a subsequent failure with a security error ${resolved ? 'of a resolved request' : 'on another characteristic'}`, async () => {
                const { connectionId } = await proxy.connect(OWNER, { address: ADDRESS });
                const failure = new Error('Other operation failed');
                peripheral.ch.writeResult = async () => {
                    const info = { requestOpcode: 0x12, handle: resolved ? 0x10 : 0x40, code: 0x0f };
                    peripheral.gatt.emit('attSecurityRequired', ADDRESS, info);
                    if (resolved) peripheral.gatt.emit('attSecurityResolved', ADDRESS, info);
                    throw failure;
                };
                let error;
                try {
                    await proxy.write(OWNER, { connectionId, characteristic: 'fff1', data: '01' });
                } catch (e) {
                    error = e;
                }
                expect(error).to.equal(failure);
                expect(peripheral.gatt.listenerCount('attSecurityRequired')).to.equal(0);
            });
        }

    });

    describe('passive subscribe', () => {
        it('forwards notifications without writing the CCCD', async () => {
            const { connectionId } = await proxy.connect(OWNER, { address: ADDRESS });
            await proxy.subscribe(OWNER, { connectionId, characteristic: 'fff1', passive: true });
            expect(peripheral.ch.calls).to.deep.equal([]);
            peripheral.ch.emit('data', Buffer.from('0102', 'hex'), true);
            peripheral.ch.emit('data', Buffer.from('ff', 'hex'), false); // a read response
            expect(sent.map(s => s.command)).to.deep.equal(['gattNotify']);
            expect(sent[0].message).to.include({ connectionId, service: 'fff0', characteristic: 'fff1', data: '0102' });

            await proxy.unsubscribe(OWNER, { connectionId, characteristic: 'fff1' });
            expect(peripheral.ch.calls).to.deep.equal([]);
            expect(peripheral.ch.listenerCount('data')).to.equal(0);
        });

        it('a characteristic without CCCD fails a normal subscribe, then works passively', async () => {
            const { connectionId } = await proxy.connect(OWNER, { address: ADDRESS });
            peripheral.ch.subscribeAsync = () => {
                setImmediate(() =>
                    peripheral.gatt.emit('attError', ADDRESS, { requestOpcode: 0x08, handle: 0x0f, code: 0x0a }),
                );
                return new Promise(() => {}); // noble never answers
            };
            let error;
            try {
                await proxy.subscribe(OWNER, { connectionId, characteristic: 'fff1' });
            } catch (e) {
                error = e;
            }
            expect(error?.message).to.equal('ATT error 0x0a (attribute not found) on fff1');
            await proxy.subscribe(OWNER, { connectionId, characteristic: 'fff1', passive: true });
            peripheral.ch.emit('data', Buffer.from('01', 'hex'), true);
            expect(sent.filter(s => s.command === 'gattNotify')).to.have.length(1);
        });

        it('a normal subscribe writes the CCCD', async () => {
            const { connectionId } = await proxy.connect(OWNER, { address: ADDRESS });
            await proxy.subscribe(OWNER, { connectionId, characteristic: 'fff1' });
            await proxy.unsubscribe(OWNER, { connectionId, characteristic: 'fff1' });
            expect(peripheral.ch.calls).to.deep.equal([['subscribe'], ['unsubscribe']]);
        });
    });

    describe('descriptors', () => {
        it('lists, reads and writes descriptors (discovered once)', async () => {
            const { connectionId } = await proxy.connect(OWNER, { address: ADDRESS });
            const base = { connectionId, characteristic: 'fff1' };
            expect(await proxy.descriptors(OWNER, base)).to.deep.equal(['2902', '0101']);
            expect(await proxy.readDescriptor(OWNER, { ...base, descriptor: '0101' })).to.equal('abcd');
            expect(
                await proxy.readDescriptor(OWNER, { ...base, descriptor: '00000101-0000-1000-8000-00805f9b34fb' }),
            ).to.equal('abcd');
            await proxy.writeDescriptor(OWNER, { ...base, descriptor: '2902', data: '0100' });
            expect(peripheral.ch.descriptorList[0].writes).to.deep.equal(['0100']);
            expect(peripheral.ch.calls.filter(c => c[0] === 'discoverDescriptors')).to.have.length(1);
        });

        it('reports an unknown descriptor', async () => {
            const { connectionId } = await proxy.connect(OWNER, { address: ADDRESS });
            let error;
            try {
                await proxy.readDescriptor(OWNER, { connectionId, characteristic: 'fff1', descriptor: '2904' });
            } catch (e) {
                error = e;
            }
            expect(error?.message).to.equal(`Descriptor 2904 not found on fff1 of ${ADDRESS}`);
        });

        it('rejects data that is not HEX', async () => {
            const { connectionId } = await proxy.connect(OWNER, { address: ADDRESS });
            let error;
            try {
                await proxy.writeDescriptor(OWNER, { connectionId, characteristic: 'fff1', descriptor: '2902', data: 'x' });
            } catch (e) {
                error = e;
            }
            expect(error?.message).to.equal('data must be a HEX string');
        });
    });
});

describe('normalizeUuid', () => {
    it('pads 16-bit UUIDs that noble reports without leading zeros', () => {
        expect(normalizeUuid('ff')).to.equal('00ff');
        expect(normalizeUuid('101')).to.equal('0101');
        expect(normalizeUuid('FFF1')).to.equal('fff1');
        expect(normalizeUuid('0000FFF1-0000-1000-8000-00805F9B34FB')).to.equal('fff1');
        expect(normalizeUuid('6e400001b5a3f393e0a9e50e24dcca9e')).to.equal('6e400001b5a3f393e0a9e50e24dcca9e');
        expect(normalizeUuid('')).to.equal('');
    });
});
