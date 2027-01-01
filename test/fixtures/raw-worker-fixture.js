const { EventEmitter } = require('node:events');
const { createWorkerRuntime, serveWorker } = require('../../build/lib/raw-controller-worker');
const noble = new EventEmitter();
noble._state = 'poweredOn';
noble._bindings = {
    _aclStreams: {},
    _handles: {},
    _connectionQueue: [],
    _hci: { isUserChannel: () => false },
};
const peripheral = new EventEmitter();
Object.assign(peripheral, {
    address: 'aa:bb:cc:dd:ee:ff',
    state: 'disconnected',
    addressType: 'public',
    connectable: true,
    rssi: -50,
    advertisement: { localName: 'Fixture', manufacturerData: Buffer.from('3412', 'hex') },
    connectAsync: async () => {
        peripheral.state = 'connected';
    },
    disconnectAsync: async () => {
        peripheral.state = 'disconnected';
    },
    discoverAllServicesAndCharacteristicsAsync: async () => ({
        characteristics: [
            {
                uuid: 'fff1',
                _serviceUuid: 'fff0',
                properties: ['read'],
                readAsync: async () => Buffer.from('abcd', 'hex'),
            },
        ],
    }),
});
const mode = Number(process.argv[2]);
let scans = 0;
noble.startScanningAsync = async () => {
    scans++;
    if (mode === 2 && scans === 2) throw new Error('fixture restart failed');
    if ((mode !== 1 && mode !== 2) || scans === 1) setImmediate(() => noble.emit('discover', peripheral));
    if (mode === 3) {
        setTimeout(() => {
            const lines = Array.from({ length: 20 }, (_, i) => `diagnostic-${i}\n`).join('');
            process.stderr.write('discarded-prefix:' + 'x'.repeat(8000) + '\n' + lines);
            process.stderr.write('last diagnostic without newline', () => process.exit(17));
        }, 25);
    }
};
noble.stopScanningAsync = async () => {
    if (mode === 4) {
        await new Promise(resolve => process.stderr.write('normal worker shutdown diagnostic\n', resolve));
    }
};
const emit = message => process.send(message);
const runtime = createWorkerRuntime(noble, emit, Number(process.argv[3]));
serveWorker(runtime, emit);
