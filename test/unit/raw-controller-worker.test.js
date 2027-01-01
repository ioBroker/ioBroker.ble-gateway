const { fork } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { join } = require('node:path');
const { Writable, PassThrough } = require('node:stream');
const { expect } = require('chai');
const { RawControllerClient } = require('../../build/lib/raw-controller-client');
const { createWorkerRuntime } = require('../../build/lib/raw-controller-worker');
const address = 'aa:bb:cc:dd:ee:ff';
const owner = 'test.0';

async function waitFor(predicate) {
    for (let tries = 0; tries < 200; tries++) {
        if (predicate()) return;
        await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error('test condition not met');
}

describe('isolated Raw HCI worker handover', function () {
    this.timeout(12000);
    let worker;
    let children;
    let advertisements;
    let lost;
    let logs;
    let stderrChunks;
    let stderr;
    let closed;
    let warningsAtLoss;
    let stallStderr;
    let releaseStderr;
    const realNow = Date.now;
    beforeEach(() => {
        children = [];
        advertisements = [];
        lost = [];
        logs = [];
        stderrChunks = [];
        closed = [];
        warningsAtLoss = [];
        stallStderr = false;
        releaseStderr = undefined;
        // Small asynchronous output sink exercises stream backpressure without
        // writing fixture diagnostics into the test runner's stderr.
        stderr = new Writable({
            highWaterMark: 32,
            write(chunk, encoding, done) {
                stderrChunks.push(Buffer.from(chunk));
                if (stallStderr) {
                    releaseStderr = done;
                } else {
                    setImmediate(done);
                }
            },
        });
        worker = new RawControllerClient(
            {
                log: (level, message) => logs.push({ level, message }),
                state: () => {},
                push: () => {},
                lost: error => {
                    warningsAtLoss.push(
                        logs.filter(x => x.level === 'warn' && x.message.includes('recent stderr')).length,
                    );
                    lost.push(error);
                },
                advertisement: adv => advertisements.push(adv),
            },
            (hci, offset) => {
                const child = fork(
                    join(__dirname, '../fixtures/raw-worker-fixture.js'),
                    [String(hci), String(offset)],
                    {
                        execArgv: [],
                        serialization: 'advanced',
                        stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
                    },
                );
                children.push(child);
                closed.push(new Promise(resolve => child.once('close', resolve)));
                return child;
            },
            stderr,
        );
    });
    afterEach(async () => {
        Date.now = realNow;
        stallStderr = false;
        releaseStderr?.();
        releaseStderr = undefined;
        await worker.shutdown().catch(() => undefined);
        for (const child of children) {
            if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        }
    });
    it('forwards binary advertisements, preserves GATT semantics, exits before reopening and never reuses IDs', async () => {
        await worker.open(0);
        await worker.start(adv => advertisements.push(adv));
        await waitFor(() => advertisements.length > 0);
        expect(advertisements[0].manufacturerData).to.deep.equal(Buffer.from('3412', 'hex'));
        const first = await worker.connect(owner, { address });
        expect(first.connectionId).to.equal('gatt1');
        expect(await worker.read(owner, { ...first, characteristic: 'fff1' })).to.equal('abcd');
        await worker.prepareBonding().then(
            () => {
                throw new Error('must not release an active GATT link');
            },
            error => expect(error.code).to.equal('BONDING_BUSY'),
        );
        expect(children[0].signalCode).to.equal(null);
        await worker.disconnect(owner, first.connectionId);
        await worker.prepareBonding();
        expect(children[0].exitCode !== null || children[0].signalCode !== null).to.equal(true);
        expect(lost).to.deep.equal([]);
        const before = advertisements.length;
        await worker.open(0);
        await worker.start(adv => advertisements.push(adv));
        await waitFor(() => advertisements.length > before);
        const second = await worker.connect(owner, { address });
        expect(second.connectionId).to.equal('gatt2');
        await worker.read(owner, { ...first, characteristic: 'fff1' }).then(
            () => {
                throw new Error('stale connection was accepted');
            },
            error => expect(error.message).to.include('Unknown or closed connection'),
        );
        expect(await worker.read(owner, { ...second, characteristic: 'fff1' })).to.equal('abcd');
    });

    it('refuses handover while an unsolicited native link or connect exists', async () => {
        const noble = new EventEmitter();
        noble._state = 'poweredOn';
        noble.startScanningAsync = async () => {};
        noble.stopScanningAsync = async () => {};
        noble._bindings = {
            _aclStreams: { 64: {} },
            _handles: { 64: address },
            _connectionQueue: [],
            _hci: { isUserChannel: () => false },
        };
        const events = [];
        const runtime = createWorkerRuntime(noble, event => events.push(event));
        await runtime.start();
        await runtime.prepareBonding().then(
            () => {
                throw new Error('native link was released');
            },
            error => expect(error.code).to.equal('BONDING_BUSY'),
        );
        expect(events.filter(e => e.type === 'state').at(-1).scanning).to.equal(true);
        await runtime.shutdown();
    });

    it('owner cleanup is a harmless no-op during the proven-idle handover before worker exit', async () => {
        const noble = new EventEmitter();
        noble._state = 'poweredOn';
        noble.startScanningAsync = async () => {};
        let releaseStop;
        noble.stopScanningAsync = async () =>
            new Promise(resolve => {
                releaseStop = resolve;
            });
        noble._bindings = {
            _aclStreams: {},
            _handles: {},
            _connectionQueue: [],
            _hci: { isUserChannel: () => false },
        };
        const runtime = createWorkerRuntime(noble, () => {});
        await runtime.start();
        const handover = runtime.prepareBonding();
        await waitFor(() => Boolean(releaseStop));
        expect(await runtime.request('dropOwner', [owner])).to.equal(0);
        await runtime.request('connect', [owner, { address }]).then(
            () => {
                throw new Error('new local GATT work must be rejected');
            },
            error => expect(error.code).to.equal('BONDING_BUSY'),
        );
        releaseStop();
        await handover;
    });

    it('rejects pending requests and reports unexpected worker loss, without keeping an orphan', async () => {
        await worker.open(0);
        children[0].kill('SIGKILL');
        await waitFor(() => lost.length === 1);
        expect(worker.isPoweredOn()).to.equal(false);
        expect(worker.list()).to.deep.equal([]);
    });

    it('resets the silence window on a successful restart with no later advertisements', async () => {
        let now = 100000;
        Date.now = () => now;
        await worker.open(1);
        await worker.start(adv => advertisements.push(adv));
        await waitFor(() => advertisements.length === 1);
        now += 65000;
        expect(worker.silentMs()).to.equal(65000);
        await worker.restart();
        expect(worker.isScanning()).to.equal(true);
        expect(worker.silentMs()).to.equal(0);
        now += 30000;
        expect(worker.silentMs()).to.equal(30000);
        now += 30000;
        expect(worker.silentMs()).to.equal(60000);
        expect(advertisements).to.have.length(1);
        await worker.stop();
        expect(worker.silentMs()).to.equal(0);
    });

    it('does not report a running scan after a failed restart, and resets only upon recovery', async () => {
        let now = 100000;
        Date.now = () => now;
        await worker.open(2);
        await worker.start(adv => advertisements.push(adv));
        await waitFor(() => advertisements.length === 1);
        now += 65000;
        await worker.restart().then(
            () => {
                throw new Error('restart must reject');
            },
            error => expect(error.message).to.include('fixture restart failed'),
        );
        expect(worker.isScanning()).to.equal(false);
        expect(worker.silentMs()).to.equal(0);
        now += 30000;
        await worker.start(adv => advertisements.push(adv));
        expect(worker.isScanning()).to.equal(true);
        expect(worker.silentMs()).to.equal(0);
        now += 60000;
        expect(worker.silentMs()).to.equal(60000);
    });

    it('forwards stderr and adds only a bounded recent tail on unexpected exit', async () => {
        await worker.open(3);
        await worker.start(adv => advertisements.push(adv));
        await waitFor(() => lost.length === 1);
        await closed[0];
        await waitFor(() => Buffer.concat(stderrChunks).toString().includes('last diagnostic without newline'));
        expect(Buffer.concat(stderrChunks).toString()).to.include('discarded-prefix:');
        expect(lost[0].message).to.include('(17)');
        const warnings = logs.filter(x => x.level === 'warn' && x.message.includes('recent stderr'));
        expect(warningsAtLoss).to.deep.equal([1]);
        expect(warnings).to.have.length(1);
        expect(warnings[0].message).to.include('last diagnostic without newline');
        expect(warnings[0].message).to.include('diagnostic-19');
        expect(warnings[0].message).not.to.include('diagnostic-0');
        expect(warnings[0].message).not.to.include('discarded-prefix');
        expect(warnings[0].message.length).to.be.lessThan(4300);
        expect(stderr.writableEnded).to.equal(false);
        expect(stderr.listenerCount('error')).to.equal(0);
    });

    it('bounds recovery and detaches the old stream even if stderr remains backpressured during reopen', async () => {
        stallStderr = true;
        await worker.open(3);
        await worker.start(adv => advertisements.push(adv));
        try {
            await new Promise(resolve => children[0].once('exit', resolve));
            // Controller ownership is cleared immediately, before any stream drain.
            expect(worker.isPoweredOn()).to.equal(false);
            expect(worker.list()).to.deep.equal([]);
            await waitFor(() => lost.length === 1);
            expect(warningsAtLoss).to.deep.equal([1]);
            await closed[0];
            expect(children[0].stderr.destroyed).to.equal(true);
            expect(stderr.listenerCount('error')).to.equal(0);
            // The previous sink write is deliberately still blocked.
            expect(stderr.writableNeedDrain).to.equal(true);
            await worker.open(0);
            expect(worker.isPoweredOn()).to.equal(true);
            await worker.start(adv => advertisements.push(adv));
            await worker.shutdown();
            await closed[1];
            expect(stderr.listenerCount('error')).to.equal(0);
            expect(lost).to.have.length(1);
        } finally {
            stallStderr = false;
            releaseStderr?.();
            releaseStderr = undefined;
        }
        expect(logs.filter(x => x.level === 'warn' && x.message.includes('recent stderr'))).to.have.length(1);
        expect(stderr.writableEnded).to.equal(false);
    });

    it('rejects reopen until the bounded unexpected-loss notification has been dispatched', async () => {
        const fakeChildren = [];
        const fakeClient = new RawControllerClient(
            {
                log: (level, message) => logs.push({ level, message }),
                state: () => {},
                push: () => {},
                lost: error => lost.push(error),
                advertisement: () => {},
            },
            () => {
                const child = new EventEmitter();
                child.pid = 1;
                child.connected = true;
                child.stderr = new PassThrough();
                child.send = (request, callback) => {
                    queueMicrotask(() => {
                        callback(null);
                        child.emit('message', { type: 'reply', id: request.id });
                    });
                    return true;
                };
                child.kill = () => {
                    child.connected = false;
                    child.emit('exit', 0, null);
                };
                fakeChildren.push(child);
                return child;
            },
            stderr,
        );
        try {
            await fakeClient.open(0);
            fakeChildren[0].stderr.write('synthetic diagnostic');
            fakeChildren[0].connected = false;
            fakeChildren[0].emit('exit', 17, null);
            expect(lost).to.deep.equal([]);
            await fakeClient.open(0).then(
                () => {
                    throw new Error('reopened before previous loss was reported');
                },
                error => expect(error.message).to.include('recovery pending'),
            );
            expect(fakeChildren).to.have.length(1);
            await waitFor(() => lost.length === 1);
            expect(fakeChildren[0].stderr.destroyed).to.equal(true);
            expect(stderr.listenerCount('error')).to.equal(0);
            await fakeClient.open(0);
            expect(fakeChildren).to.have.length(2);
            expect(lost).to.have.length(1);
        } finally {
            await fakeClient.shutdown().catch(() => undefined);
            await waitFor(() => fakeChildren.every(child => child.stderr.destroyed));
        }
    });

    it('cleans up a normally exiting worker even if its stderr sink never drains', async () => {
        stallStderr = true;
        await worker.open(4);
        await worker.start(adv => advertisements.push(adv));
        try {
            await worker.shutdown();
            expect(worker.isPoweredOn()).to.equal(false);
            await closed[0];
            expect(stderr.writableNeedDrain).to.equal(true);
            expect(children[0].stderr.destroyed).to.equal(true);
            expect(stderr.listenerCount('error')).to.equal(0);
            expect(logs.filter(x => x.level === 'warn' && x.message.includes('recent stderr'))).to.deep.equal([]);
            expect(lost).to.deep.equal([]);
            expect(stderr.writableEnded).to.equal(false);
        } finally {
            stallStderr = false;
            releaseStderr?.();
            releaseStderr = undefined;
        }
    });

    it('forwards diagnostic stderr on expected exit without reporting worker loss or tail warnings', async () => {
        await worker.open(4);
        await worker.start(adv => advertisements.push(adv));
        await worker.shutdown();
        await closed[0];
        expect(Buffer.concat(stderrChunks).toString()).to.include('normal worker shutdown diagnostic');
        expect(logs.filter(x => x.level === 'warn' && x.message.includes('recent stderr'))).to.deep.equal([]);
        expect(lost).to.deep.equal([]);
        expect(stderr.writableEnded).to.equal(false);
        expect(stderr.listenerCount('error')).to.equal(0);
    });

    it('unload exits the raw worker and cancels all remaining connections', async () => {
        await worker.open(0);
        await worker.start(adv => advertisements.push(adv));
        await waitFor(() => advertisements.length > 0);
        await worker.connect(owner, { address });
        await worker.shutdown();
        expect(children[0].exitCode !== null || children[0].signalCode !== null).to.equal(true);
        expect(worker.list()).to.deep.equal([]);
        expect(lost).to.deep.equal([]);
    });
});
