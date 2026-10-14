import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  certInstallGuide,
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

test('certificate guidance names the CA file and both install paths', () => {
  const guide = certInstallGuide('/work/.e2e/mitmproxy/mitmproxy-ca-cert.cer', 'emulator-5554');
  assert.match(guide, /does not install certificates/);
  assert.match(guide, /mitmproxy-ca-cert\.cer/);
  assert.match(guide, /http:\/\/mitm\.it/);
  assert.match(guide, /adb -s emulator-5554 push \/work\/\.e2e\/mitmproxy\/mitmproxy-ca-cert\.cer \/sdcard\/mitmproxy-ca\.crt/);
  assert.match(guide, /CA certificate/);
  assert.match(guide, /installed and trusted/);
  assert.ok(!guide.includes('adb -s  push'));
});

test('certificate guidance works without a serial', () => {
  const guide = certInstallGuide('/tmp/ca.pem');
  assert.match(guide, /adb push \/tmp\/ca\.pem \/sdcard\/mitmproxy-ca\.crt/);
});
