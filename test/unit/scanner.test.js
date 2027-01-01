// BleScanner on noble's own GAP layer with a simulated HCI.
const { EventEmitter } = require('node:events');
const { expect } = require('chai');
const Gap = require('@stoprocent/noble/lib/hci-socket/gap');
const { BleScanner } = require('../../build/lib/scanner');
const { createWorkerRuntime } = require('../../build/lib/raw-controller-worker');

const timers = { setTimeout, clearTimeout, delay: ms => new Promise(resolve => setTimeout(resolve, ms)) };

function makeNoble() {
    const hci = new EventEmitter();
    hci.answers = { true: 0, false: 0 };
    hci.setScanParameters = () => {};
    hci.setScanEnabled = enabled => setImmediate(() => hci.emit('leScanEnableSet', hci.answers[enabled]));
    const gap = new Gap(hci);
    const noble = new EventEmitter();
    noble.state = 'poweredOn';
    noble._bindings = { _hci: hci };
    gap.on('scanStop', () => noble.emit('scanStop'));
    noble.startScanningAsync = async () => {
        gap.startScanning(true);
        await new Promise(resolve => gap.once('scanStart', resolve));
    };
    noble.stopScanningAsync = async () => {
        gap.stopScanning();
        await new Promise(resolve => gap.once('scanStop', resolve));
    };
    return { noble, hci };
}
const settle = () => new Promise(resolve => setTimeout(resolve, 5));

describe('BLE scanner', () => {
    let noble;
    let hci;
    let logs;
    let changes;
    let scanner;

    beforeEach(() => {
        ({ noble, hci } = makeNoble());
        logs = [];
        changes = 0;
        const log = level => m => logs.push(`${level}: ${m}`);
        scanner = new BleScanner(
            noble,
            { info: log('info'), warn: log('warn'), error: log('error'), debug: log('debug') },
            timers,
            () => changes++,
        );
    });

    it('notices that the controller refused a scan which noble reports as started', async () => {
        hci.answers.true = 0x0c;
        await scanner.start(() => {});
        await settle();
        expect(scanner.isScanning()).to.equal(true);
        expect(scanner.refusedStatus()).to.equal(0x0c);
        expect(changes).to.equal(2); // started, refused
        hci.answers.true = 0;
        await scanner.restart();
        await settle();
        expect(scanner.isScanning()).to.equal(true);
        expect(scanner.refusedStatus()).to.equal(undefined);
        expect(hci.listenerCount('leScanEnableSet')).to.equal(2); // noble and the scanner, once
        await scanner.stop();
        expect(scanner.refusedStatus()).to.equal(undefined);
    });

    it('reports nothing for an accepted scan, and logs starts and stops only at debug level', async () => {
        await scanner.start(() => {});
        await settle();
        expect(scanner.refusedStatus()).to.equal(undefined);
        await scanner.suspend();
        await scanner.resume();
        await scanner.stop();
        expect(logs).to.deep.equal([
            'debug: BLE scan started',
            'debug: BLE scan paused',
            'debug: BLE scan resumed',
            'debug: BLE scan stopped',
        ]);
    });

    it('passes a refusal on from the worker', async () => {
        const events = [];
        hci.answers.true = 0x0c;
        const runtime = createWorkerRuntime(noble, e => events.push(e));
        await runtime.start();
        await settle();
        const last = () => events.filter(e => e.type === 'state').at(-1);
        expect(last()).to.include({ scanning: true, scanRefused: 0x0c });
        hci.answers.true = 0;
        await runtime.restart();
        await settle();
        expect(last()).to.include({ scanning: true, scanRefused: undefined });
        await runtime.stop();
    });
});
