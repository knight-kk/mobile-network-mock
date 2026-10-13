import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  certInjectScript,
  clearProxySettingArgs,
  deviceSerials,
  isEmulator,
  proxyHost,
  proxySettingArgs,
} from '../src/android.ts';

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

test('the CA script bind-mounts the store into zygote', () => {
  const script = certInjectScript();
  assert.match(script, /nsenter -t "\$Z_PID" -m/);
  assert.match(script, /mount -t tmpfs tmpfs \/system\/etc\/security\/cacerts/);
  assert.match(script, /E2E_CA_VISIBLE/);
  assert.match(script, /E2E_CA_NO_NSENTER/);
});
