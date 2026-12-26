import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  certInstallGuide,
  clearDeviceProxy,
  clearProxySettingArgs,
  deviceSerials,
  inspectProxyHealth,
  isEmulator,
  parseAdbDevices,
  parseReverseTunnels,
  prepareDevice,
  proxyHost,
  proxySettingArgs,
  readDeviceProxyState,
  resetDeviceProxy,
  resolveSerial,
  restoreDeviceProxy,
  type AdbExec,
} from '../src/android.ts';

interface FakeAdb {
  adb: AdbExec;
  /** The adb arguments of every call, without the `-s <serial>` prefix. */
  calls: string[][];
  serials: (string | undefined)[];
}

/** An adb stand-in that answers settings and reverse queries from a map. */
function createFakeAdb(
  options: { settings?: Record<string, string>; reverseList?: string; devices?: string } = {},
): FakeAdb {
  const calls: string[][] = [];
  const serials: (string | undefined)[] = [];
  const settings = options.settings ?? {};
  const adb: AdbExec = {
    async run(args, runOptions) {
      calls.push([...args]);
      serials.push(runOptions?.serial);
      const joined = args.join(' ');
      if (joined === 'devices' || joined === 'devices -l') return options.devices ?? 'device-1\tdevice\n';
      if (joined.startsWith('shell settings get ')) return settings[args[4]!] ?? 'null';
      if (joined === 'reverse --list') return options.reverseList ?? '';
      return '';
    },
  };
  return { adb, calls, serials };
}

test('adb devices output keeps only rows in the device state', () => {
  const output = [
    'List of devices attached',
    'emulator-5554          device product:sdk_gphone64_arm64 model:sdk_gphone64_arm64',
    'adb-PLY110-tcp         offline product:PLY110',
    'unauthorized-phone     unauthorized',
    '',
  ].join('\n');
  assert.deepEqual(deviceSerials(output), ['emulator-5554']);
});

test('emulators use the host alias and other devices use adb reverse', () => {
  assert.equal(isEmulator('emulator-5554', ''), true);
  assert.equal(isEmulator('RFCN123', '1'), true);
  assert.equal(isEmulator('RFCN123', '0\n'), false);
  assert.equal(isEmulator('RFCN123', '\n1\n'), true);
  assert.deepEqual(proxyHost(true), { host: '10.0.2.2', reverse: false });
  assert.deepEqual(proxyHost(false), { host: '127.0.0.1', reverse: true });
});

test('proxy settings name the host and clear them afterwards', () => {
  assert.deepEqual(proxySettingArgs('10.0.2.2', 8080), [
    ['settings', 'put', 'global', 'http_proxy', '10.0.2.2:8080'],
    ['settings', 'put', 'global', 'global_http_proxy_host', '10.0.2.2'],
    ['settings', 'put', 'global', 'global_http_proxy_port', '8080'],
    ['settings', 'put', 'global', 'global_http_proxy_exclusion_list', 'localhost,127.0.0.1'],
  ]);
  assert.ok(clearProxySettingArgs().some((args) => args.includes('http_proxy') && args.includes(':0')));
});

test('certificate guidance names the CA file and both install paths', () => {
  const guide = certInstallGuide('/work/.e2e/mitmproxy/mitmproxy-ca-cert.cer', 'emulator-5554');
  assert.match(guide, /does not install certificates/);
  assert.match(guide, /mitmproxy-ca-cert\.cer/);
  assert.match(guide, /http:\/\/mitm\.it/);
  assert.match(guide, /adb -s emulator-5554 push \/work\/\.e2e\/mitmproxy\/mitmproxy-ca-cert\.cer \/sdcard\/mitmproxy-ca.crt/);
  assert.match(guide, /CA certificate/);
  assert.match(guide, /installed and trusted/);
  assert.ok(!guide.includes('adb -s  push'));
});

test('certificate guidance works without a serial', () => {
  const guide = certInstallGuide('/tmp/ca.pem');
  assert.match(guide, /adb push \/tmp\/ca.pem \/sdcard\/mitmproxy-ca.crt/);
});

test('the device proxy state is read back from the device', async () => {
  const { adb } = createFakeAdb({
    settings: {
      http_proxy: '127.0.0.1:51548',
      global_http_proxy_host: '127.0.0.1',
      global_http_proxy_port: '51548',
      global_http_proxy_exclusion_list: 'localhost,127.0.0.1',
    },
    reverseList: 'adb-3B666F00GRP00000 tcp:51548 tcp:51548\n',
  });

  const state = await readDeviceProxyState(adb, 'device-1');

  assert.equal(state.serial, 'device-1');
  assert.equal(state.httpProxy, '127.0.0.1:51548');
  assert.equal(state.host, '127.0.0.1');
  assert.equal(state.port, 51548);
  assert.equal(state.exclusionList, 'localhost,127.0.0.1');
  assert.deepEqual(state.reverseTunnels, [{ devicePort: 51548, hostPort: 51548 }]);
});

test('a device without a proxy reports empty settings', async () => {
  const { adb } = createFakeAdb();

  const state = await readDeviceProxyState(adb, 'device-1');

  assert.equal(state.httpProxy, null);
  assert.equal(state.host, null);
  assert.equal(state.port, null);
  assert.equal(state.exclusionList, null);
  assert.deepEqual(state.reverseTunnels, []);
});

test('the reverse tunnels are read from the adb listing', () => {
  assert.deepEqual(parseReverseTunnels(''), []);
  assert.deepEqual(parseReverseTunnels('host-1 tcp:8080 tcp:8080'), [{ devicePort: 8080, hostPort: 8080 }]);
  assert.deepEqual(parseReverseTunnels('192.168.3.170:40467 tcp:51548 tcp:51548\n'), [
    { devicePort: 51548, hostPort: 51548 },
  ]);
  assert.deepEqual(parseReverseTunnels('host-1 tcp:9000 tcp:1234\nhost-2 tcp:7000 tcp:7000\n'), [
    { devicePort: 9000, hostPort: 1234 },
    { devicePort: 7000, hostPort: 7000 },
  ]);
});

test('a proxy whose port nobody listens on is stale, a live one is not', async () => {
  const dead = await readDeviceProxyState(
    createFakeAdb({ settings: { http_proxy: '127.0.0.1:51548' } }).adb,
    'device-1',
  );
  const health = await inspectProxyHealth(dead, async () => false);
  assert.equal(health.stale, true);
  assert.match(health.reason, /nothing listens there/);

  const live = await readDeviceProxyState(
    createFakeAdb({ settings: { http_proxy: '127.0.0.1:51548' } }).adb,
    'device-1',
  );
  const alive = await inspectProxyHealth(live, async () => true);
  assert.equal(alive.stale, false);
  assert.match(alive.reason, /something is listening/);

  const none = await readDeviceProxyState(createFakeAdb().adb, 'device-1');
  assert.equal((await inspectProxyHealth(none)).stale, false);

  const other = await readDeviceProxyState(
    createFakeAdb({ settings: { http_proxy: '10.0.2.2:8888' } }).adb,
    'device-1',
  );
  const outside = await inspectProxyHealth(other);
  assert.equal(outside.stale, false);
  assert.match(outside.reason, /outside this machine/);
});

test('clearing the device proxy removes the settings and only the dead tunnels', async () => {
  const { adb, calls } = createFakeAdb({
    reverseList: 'host-1 tcp:51548 tcp:51548\nhost-1 tcp:60000 tcp:60000\nhost-1 tcp:9000 tcp:9000\n',
  });

  await clearDeviceProxy(adb, 'device-1', {
    port: 51548,
    probe: async (candidate) => candidate === 9000,
  });

  const removals = calls
    .filter((call) => call.includes('--remove'))
    .map((call) => call[call.length - 1]);
  assert.deepEqual(removals, ['tcp:51548', 'tcp:60000']);
  assert.ok(calls.some((call) => call.join(' ') === 'shell settings delete global http_proxy'));
  assert.ok(calls.some((call) => call.join(' ') === 'shell settings delete global global_http_proxy_host'));
  assert.ok(calls.some((call) => call.join(' ') === 'shell settings delete global global_http_proxy_port'));
  assert.ok(calls.some((call) => call.join(' ') === 'shell settings delete global global_http_proxy_exclusion_list'));
});

test('restoring puts the proxy the device had back', async () => {
  const { adb, calls } = createFakeAdb();

  await restoreDeviceProxy(adb, 'device-1', {
    httpProxy: '10.0.2.2:8888',
    host: '10.0.2.2',
    port: 8888,
    exclusionList: null,
  });

  assert.ok(calls.some((call) => call.join(' ') === 'shell settings put global http_proxy 10.0.2.2:8888'));
  assert.ok(calls.some((call) => call.join(' ') === 'shell settings put global global_http_proxy_host 10.0.2.2'));
  assert.ok(calls.some((call) => call.join(' ') === 'shell settings put global global_http_proxy_port 8888'));
  assert.ok(calls.some((call) => call.join(' ') === 'shell settings delete global global_http_proxy_exclusion_list'));
});

test('preparing a device clears the proxy an earlier run left behind', async () => {
  const { adb, calls } = createFakeAdb({
    settings: { http_proxy: '127.0.0.1:51548', global_http_proxy_host: '127.0.0.1' },
    reverseList: 'host-1 tcp:51548 tcp:51548\n',
  });

  const prepared = await prepareDevice(adb, {
    certPath: '/tmp/ca.pem',
    port: 43210,
    probe: async () => false,
  });

  const cleared = calls.findIndex((call) => call.join(' ') === 'shell settings delete global http_proxy');
  const configured = calls.findIndex((call) => call.join(' ') === 'shell settings put global http_proxy 127.0.0.1:43210');
  assert.ok(cleared >= 0, 'the stale proxy has to be cleared');
  assert.ok(configured > cleared, 'the stale proxy is cleared before the new one is set');
  assert.equal(prepared.serial, 'device-1');
  assert.equal(prepared.previousProxy?.httpProxy, '127.0.0.1:51548');
});

test('parseAdbDevices extracts serial and model for online devices only', () => {
  const output = [
    'List of devices attached',
    'emulator-5554          device product:sdk_gphone64_arm64 model:Pixel_8 transport_id:1',
    '192.168.1.5:5555       device product:pl1 model:PLY110 transport_id:2',
    'adb-old                offline model:OLD',
    'usb-unauth             unauthorized model:UNAUTH',
  ].join('\n');
  assert.deepEqual(parseAdbDevices(output), [
    { serial: 'emulator-5554', model: 'Pixel_8' },
    { serial: '192.168.1.5:5555', model: 'PLY110' },
  ]);
});

test('resolveSerial matches device model, env var, and formats multi-device errors', async () => {
  const savedSerial = process.env.ANDROID_SERIAL;
  const savedDevice = process.env.E2E_ANDROID_DEVICE;
  delete process.env.ANDROID_SERIAL;
  delete process.env.E2E_ANDROID_DEVICE;

  try {
    const devices = [
      'List of devices attached',
      'emulator-5554  device model:Pixel_8',
      'usb-ply        device model:PLY110',
    ].join('\n');
    const { adb } = createFakeAdb({ devices });

    assert.equal(await resolveSerial(adb, undefined, 'PLY110'), 'usb-ply');

    process.env.E2E_ANDROID_DEVICE = 'Pixel_8';
    assert.equal(await resolveSerial(adb), 'emulator-5554');
    delete process.env.E2E_ANDROID_DEVICE;

    await assert.rejects(
      () => resolveSerial(adb, undefined, 'MissingModel'),
      /no Android device matches model "MissingModel".*emulator-5554 \(Pixel_8\).*usb-ply \(PLY110\)/,
    );

    await assert.rejects(
      () => resolveSerial(adb),
      /more than one Android device is connected \(emulator-5554 \(Pixel_8\), usb-ply \(PLY110\)\)/,
    );

    const dup = createFakeAdb({
      devices: 'a\tdevice model:Pixel_8\nb\tdevice model:Pixel_8\n',
    });
    await assert.rejects(
      () => resolveSerial(dup.adb, undefined, 'Pixel_8'),
      /more than one Android device matches model "Pixel_8" \(a, b\)/,
    );
  } finally {
    if (savedSerial === undefined) delete process.env.ANDROID_SERIAL;
    else process.env.ANDROID_SERIAL = savedSerial;
    if (savedDevice === undefined) delete process.env.E2E_ANDROID_DEVICE;
    else process.env.E2E_ANDROID_DEVICE = savedDevice;
  }
});

test('resetDeviceProxy removes the active loopback reverse tunnel even when port is still listed', async () => {
  const { adb, calls } = createFakeAdb({
    settings: { http_proxy: '127.0.0.1:51548' },
    reverseList: 'device-1 tcp:51548 tcp:51548\n',
  });

  await resetDeviceProxy('device-1', adb);

  assert.ok(calls.some((call) => call.join(' ') === 'reverse --remove tcp:51548'));
  assert.ok(calls.some((call) => call.join(' ') === 'shell settings delete global http_proxy'));
});
