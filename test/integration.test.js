const path = require('node:path');
const { tests } = require('@iobroker/testing');

// Start the adapter in a fresh js-controller and check that it runs.
// The gateway opens no Bluetooth controller before the first subscription,
// so this works on CI machines without Bluetooth.
// See https://github.com/ioBroker/testing for options.
tests.integration(path.join(__dirname, '..'));
