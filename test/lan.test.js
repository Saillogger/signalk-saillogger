'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { lanAddresses, isOnLink, isAllowedHost, bindAddress, isLanInterface } = require('../lib/local/lan');

const v4 = (address, prefix, extra = {}) => ({
  address, netmask: '255.255.255.0', family: 'IPv4', internal: false, cidr: `${address}/${prefix}`, ...extra,
});
const v6 = (address, prefix, extra = {}) => ({
  address, netmask: 'ffff:ffff:ffff:ffff::', family: 'IPv6', internal: false, cidr: `${address}/${prefix}`, scopeid: 0, ...extra,
});

test('LAN addresses: private and link-local IPv4, link-local and unique local IPv6, on LAN interfaces only', () => {
  const found = lanAddresses({
    lo: [v4('127.0.0.1', 8, { internal: true }), v6('::1', 128, { internal: true })],
    eth0: [v4('192.168.1.5', 24), v6('fe80::1:2', 64), v6('fd12:3456:789a:1::5', 64), v6('2001:db8::5', 64)],
    wlan0: [v4('10.10.0.7', 16), v4('203.0.113.9', 24)],
    'll-eth0': [v4('169.254.3.4', 16)],
    ppp0: [v4('10.64.0.2', 32)],
    wwan0: [v4('10.65.1.2', 24)],
    docker0: [v4('172.17.0.1', 16)],
    'br-1a2b3c': [v4('172.18.0.1', 16)],
    veth9a8b: [v6('fe80::9', 64)],
    eth1: [v4('169.254.10.20', 16), v4('172.20.1.1', 12), v4('100.64.1.2', 10)],
  });
  assert.deepEqual(found, [
    { name: 'eth0', address: '192.168.1.5', family: 'IPv4', prefix: 24 },
    { name: 'eth0', address: 'fe80::1:2', family: 'IPv6', prefix: 64 },
    { name: 'eth0', address: 'fd12:3456:789a:1::5', family: 'IPv6', prefix: 64 },
    { name: 'wlan0', address: '10.10.0.7', family: 'IPv4', prefix: 16 },
    { name: 'eth1', address: '169.254.10.20', family: 'IPv4', prefix: 16 },
    { name: 'eth1', address: '172.20.1.1', family: 'IPv4', prefix: 12 },
  ]);
});

test('LAN interfaces: everything but loopback, cellular, tunnels, VPNs, docker, veth, bridges and ll-', () => {
  for (const name of ['eth0', 'wlan0', 'en0', 'lowpan0', 'enp3s0', 'Ethernet', 'Wi-Fi', 'wlp2s0']) assert.equal(isLanInterface(name), true, name);
  const skipped = [
    'lo', 'ppp0', 'wwan0', 'wwp0s20f0u6', 'wwx0a1b2c3d4e5f', 'rmnet_data0', 'tun0', 'tap0', 'wg0', 'tailscale0', 'zt7nnig26',
    'utun3', 'ipsec0', 'vti0', 'docker0', 'veth1', 'br-abc', 'll-eth0',
  ];
  for (const name of skipped) assert.equal(isLanInterface(name), false, name);
  // Their addresses are not LAN addresses, private as they are.
  assert.deepEqual(lanAddresses({ tun0: [v4('10.8.0.2', 24)], wg0: [v4('10.9.0.2', 24)], tailscale0: [v6('fd7a:115c:a1e0::1', 48)] }), []);
});

test('LAN addresses: a numeric family, and a prefix from the netmask when there is no CIDR', () => {
  const found = lanAddresses({ en0: [{ address: '192.168.4.2', netmask: '255.255.252.0', family: 4, internal: false, cidr: null }] });
  assert.deepEqual(found, [{ name: 'en0', address: '192.168.4.2', family: 'IPv4', prefix: 22 }]);
  assert.deepEqual(lanAddresses({}), []);
  assert.deepEqual(lanAddresses({ eth0: undefined, wlan0: [null] }), []);
});

test('a link-local IPv6 address is bound on its interface', () => {
  assert.equal(bindAddress({ name: 'eth0', address: 'fe80::1:2', family: 'IPv6', prefix: 64 }), 'fe80::1:2%eth0');
  assert.equal(bindAddress({ name: 'eth0', address: 'fd12::5', family: 'IPv6', prefix: 64 }), 'fd12::5');
  assert.equal(bindAddress({ name: 'eth0', address: '192.168.1.5', family: 'IPv4', prefix: 24 }), '192.168.1.5');
});

test('on-link sources: the subnet of the address reached, or link-local', () => {
  const lan4 = { address: '192.168.1.5', family: 'IPv4', prefix: 24 };
  assert.equal(isOnLink('192.168.1.77', lan4), true);
  assert.equal(isOnLink('::ffff:192.168.1.77', lan4), true);
  assert.equal(isOnLink('169.254.9.9', lan4), true);
  assert.equal(isOnLink('192.168.2.77', lan4), false);
  assert.equal(isOnLink('8.8.8.8', lan4), false);
  assert.equal(isOnLink('fe80::1', lan4), false, 'an IPv6 source on an IPv4 address');
  assert.equal(isOnLink(undefined, lan4), false);
  assert.equal(isOnLink('not an address', lan4), false);
  assert.equal(isOnLink('127.0.0.1', lan4), false, 'loopback, on a LAN address');
  assert.equal(isOnLink('127.0.0.1', { address: '127.0.0.1', family: 'IPv4', prefix: 8 }), true, 'on loopback, as tests and the dev script listen');

  const ula = { address: 'fd12:3456:789a:1::5', family: 'IPv6', prefix: 64 };
  assert.equal(isOnLink('fd12:3456:789a:1:abcd::9', ula), true);
  assert.equal(isOnLink('fe80::abcd%eth0', ula), true);
  assert.equal(isOnLink('fd12:3456:789a:2::9', ula), false);
  assert.equal(isOnLink('2001:db8::9', ula), false);
  assert.equal(isOnLink('192.168.1.77', ula), false);

  const linkLocal = { address: 'fe80::1:2', family: 'IPv6', prefix: 64 };
  assert.equal(isOnLink('fe80::99', linkLocal), true);
  assert.equal(isOnLink('2001:db8::9', linkLocal), false);
});

test('Host: an IP literal, localhost, a .local name or the host name; nothing else', () => {
  const allowed = [
    '192.168.1.5', '192.168.1.5:27853', '[fe80::1]:27853', '[fe80::1%25eth0]:27853', '[fd12::5]',
    'localhost', 'localhost:27853', 'saillogger-1a2b3c4d.local', 'Saillogger-1A2B3C4D.local:27853', 'boat.local.',
    'boathost', 'BOATHOST:27853',
  ];
  for (const host of allowed) assert.equal(isAllowedHost(host, 'boathost'), true, host);
  const refused = [
    undefined, '', 'evil.example', 'evil.example:27853', 'local', '.local', 'localhost.evil.example',
    'saillogger.local.evil.example', 'x.local:abc', '[evil.example]', '192.168.1.5.evil.example', 'boathost.evil.example',
  ];
  for (const host of refused) assert.equal(isAllowedHost(host, 'boathost'), false, String(host));
});
