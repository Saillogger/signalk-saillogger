/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 *
 * The boat's network, as the plugin's local services see it.
 *
 *   - LAN interfaces: all but the loopback (lo); cellular, tunnel and VPN
 *     interfaces (ppp*, ww*, rmnet*, tun*, tap*, wg*, tailscale*, zt*,
 *     utun*, ipsec*, vti*); and docker*, veth*, br-* and ll-*.
 *   - LAN addresses, on those: IPv4 private (10/8, 172.16/12, 192.168/16)
 *     and link-local (169.254/16), and IPv6 link-local (fe80::/10) and
 *     unique local (fc00::/7).
 *   - A source is on-link when it is in the subnet of the address it
 *     reached, or link-local.
 */

'use strict';

const net = require('net');
const os = require('os');
const { KEY_NEEDS } = require('../pairing/device-key');

const SKIPPED_INTERFACE = /^(ppp|ww|rmnet|tun|tap|wg|tailscale|zt|utun|ipsec|vti|docker|veth|br-|ll-)/;

/**
 * Subnets to check an address against. On a Node.js that cannot make a device
 * key no address is in them, so that nothing listens for an app that could not
 * pair; before 14.18 there is no net.BlockList either.
 */
function subnets(entries) {
  if (KEY_NEEDS) return { check: () => false };
  const list = new net.BlockList();
  for (const [address, prefix, family] of entries) list.addSubnet(address, prefix, family);
  return list;
}

const LAN_IPV4 = subnets([['10.0.0.0', 8, 'ipv4'], ['172.16.0.0', 12, 'ipv4'], ['192.168.0.0', 16, 'ipv4'], ['169.254.0.0', 16, 'ipv4']]);
const LAN_IPV6 = subnets([['fe80::', 10, 'ipv6'], ['fc00::', 7, 'ipv6']]);
const LINK_LOCAL = subnets([['169.254.0.0', 16, 'ipv4'], ['fe80::', 10, 'ipv6']]);

function isLanInterface(name) {
  return typeof name === 'string' && name !== 'lo' && !SKIPPED_INTERFACE.test(name);
}

function familyOf(entry) {
  if (entry.family === 'IPv4' || entry.family === 4) return 'IPv4';
  if (entry.family === 'IPv6' || entry.family === 6) return 'IPv6';
  return null;
}

/** An address without its zone (fe80::1%eth0) or IPv4-mapped prefix. */
function plainAddress(address) {
  const text = String(address || '').replace(/%.*$/, '');
  return /^::ffff:\d+\.\d+\.\d+\.\d+$/i.test(text) ? text.slice(7) : text;
}

function prefixOf(entry, family) {
  const fromCidr = typeof entry.cidr === 'string' ? Number(entry.cidr.split('/')[1]) : NaN;
  if (Number.isInteger(fromCidr)) return fromCidr;
  if (family === 'IPv4' && typeof entry.netmask === 'string' && net.isIPv4(entry.netmask)) {
    return entry.netmask.split('.').reduce((bits, octet) => bits + (Number(octet) >>> 0).toString(2).replace(/0/g, '').length, 0);
  }
  return family === 'IPv4' ? 24 : 64;
}

function isLanAddress(address, family) {
  if (family === 'IPv4') return net.isIPv4(address) && LAN_IPV4.check(address, 'ipv4');
  if (family === 'IPv6') return net.isIPv6(address) && LAN_IPV6.check(address, 'ipv6');
  return false;
}

/**
 * The LAN addresses of the LAN interfaces: [{ name, address, family, prefix }],
 * from os.networkInterfaces() or its like.
 */
function lanAddresses(interfaces = os.networkInterfaces()) {
  const out = [];
  for (const [name, entries] of Object.entries(interfaces || {})) {
    if (!isLanInterface(name) || !Array.isArray(entries)) continue;
    for (const entry of entries) {
      if (!entry || entry.internal) continue;
      const family = familyOf(entry);
      const address = plainAddress(entry.address);
      if (!family || !isLanAddress(address, family)) continue;
      out.push({ name, address, family, prefix: prefixOf(entry, family) });
    }
  }
  return out;
}

/** The address to bind for a LAN address: link-local IPv6 with its interface. */
function bindAddress({ address, family, name }) {
  return family === 'IPv6' && LINK_LOCAL.check(address, 'ipv6') ? `${address}%${name}` : address;
}

/** Whether `source` is on-link for the LAN address { address, family, prefix } it reached. */
function isOnLink(source, local) {
  const ip = plainAddress(source);
  const type = local.family === 'IPv4' ? 'ipv4' : 'ipv6';
  if (type === 'ipv4' ? !net.isIPv4(ip) : !net.isIPv6(ip)) return false;
  if (LINK_LOCAL.check(ip, type)) return true;
  return subnets([[plainAddress(local.address), local.prefix, type]]).check(ip, type);
}

/**
 * Whether a Host header names this device as the app reaches it: an IP
 * literal, localhost, a .local name, or the host name.
 */
function isAllowedHost(header, hostName = os.hostname()) {
  if (typeof header !== 'string') return false;
  const value = header.trim().toLowerCase();
  const bracketed = /^\[([^\]]+)\](?::\d{1,5})?$/.exec(value);
  if (bracketed) return net.isIPv6(bracketed[1].replace(/%(25)?[^%]*$/, ''));
  const host = value.replace(/:\d{1,5}$/, '').replace(/\.$/, '');
  if (host === '') return false;
  if (net.isIPv4(host)) return true;
  if (host === 'localhost' || (host.endsWith('.local') && host.length > '.local'.length)) return /^[a-z0-9.-]+$/.test(host);
  return typeof hostName === 'string' && hostName !== '' && host === hostName.toLowerCase();
}

module.exports = { lanAddresses, isLanInterface, isLanAddress, isOnLink, isAllowedHost, bindAddress, plainAddress };
