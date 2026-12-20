/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 *
 * UPnP media renderers: SSDP discovery, their device descriptions, pairing
 * one with a stereo, and the AVTransport actions that play a URL on it.
 */

'use strict';

const dgram = require('dgram');
const http = require('http');
const os = require('os');

const SSDP = { address: '239.255.255.250', port: 1900 };
const RENDERER_TARGET = 'urn:schemas-upnp-org:device:MediaRenderer:1';
const RENDERER_TYPE = /^urn:schemas-upnp-org:device:MediaRenderer:\d+$/;
const AV_TRANSPORT = /^urn:schemas-upnp-org:service:AVTransport:[12]$/;
const MAX_BODY_BYTES = 256 * 1024;
const MAX_DEPTH = 32; // of the XML elements read
const MAX_ANSWERS = 32; // kept from one search, so locations described

const DEFAULTS = {
  searchMs: 2500, // listening for answers to a search
  resendMs: 800, // a second search, as UDP can be lost
  mx: 2,
  describeMs: 3000,
  soapMs: 6000,
};

/** The host's IPv4 addresses, apart from loopback. */
function localAddresses() {
  const addresses = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) {
      if ((a.family === 'IPv4' || a.family === 4) && !a.internal) addresses.push(a.address);
    }
  }
  return addresses;
}

function escapeXml(value) {
  return String(value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]));
}

function decodeEntities(text) {
  return text.replace(/&(lt|gt|amp|quot|apos|#\d+|#x[0-9a-f]+);/gi, (all, e) => {
    const name = e.toLowerCase();
    const named = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };
    if (Object.prototype.hasOwnProperty.call(named, name)) return named[name];
    const code = name[1] === 'x' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : all;
  });
}

/**
 * The elements of an XML document and their text, enough for device
 * descriptions and SOAP answers: attributes and namespace prefixes are
 * dropped, and the content of elements nested deeper than MAX_DEPTH goes to
 * the deepest one read. An unclosed comment or CDATA section runs to the
 * end. Linear in time: no part of a tag reads past a '<'.
 */
function parseXml(xml) {
  const root = { name: '', children: [], text: '' };
  const stack = [root];
  const re = /<!--[\s\S]*?(?:-->|$)|<!\[CDATA\[([\s\S]*?)(?:\]\]>|$)|<([/?!]?)([^\s/<>]+)(?:[\s/][^<>]*?)??(\/?)>|([^<]+)/g;
  let m;
  while ((m = re.exec(xml)) !== null) {
    const top = stack[stack.length - 1];
    if (m[1] !== undefined) {
      top.text += m[1];
    } else if (m[5] !== undefined) {
      top.text += decodeEntities(m[5]);
    } else if (m[3] !== undefined && m[2] !== '?' && m[2] !== '!') {
      const name = m[3].replace(/^[^:]*:/, '');
      if (m[2] === '/') {
        const i = stack.map((el) => el.name).lastIndexOf(name);
        if (i > 0) stack.length = i;
      } else {
        const el = { name, children: [], text: '' };
        top.children.push(el);
        if (m[4] !== '/' && stack.length <= MAX_DEPTH) stack.push(el);
      }
    }
  }
  return root;
}

function child(el, name) {
  return (el && el.children.find((c) => c.name === name)) || null;
}

function children(el, name) {
  return el ? el.children.filter((c) => c.name === name) : [];
}

function text(el, name) {
  const c = child(el, name);
  const t = c ? c.text.trim() : '';
  return t || null;
}

function devicesIn(el, devices = []) {
  for (const device of children(el, 'device')) {
    devices.push(device);
    devicesIn(child(device, 'deviceList'), devices);
  }
  return devices;
}

// A URL from a description, on the host that described it.
function sameHostUrl(value, base, location) {
  if (!value) return null;
  try {
    const url = new URL(value, base);
    const from = new URL(location);
    return url.protocol === 'http:' && url.host === from.host ? url.href : null;
  } catch (err) {
    return null;
  }
}

/**
 * The media renderers a device description describes, with an AVTransport:
 * [{ udn, friendlyName, manufacturer, modelName, serialNumber, location,
 * address, controlURL, serviceType }].
 */
function parseDescription(xml, location) {
  const root = child(parseXml(xml), 'root');
  if (!root) return [];
  let base = location;
  try {
    base = new URL(text(root, 'URLBase') || location).href;
  } catch (err) {
    // Not a URL: the description's own location stands.
  }
  const renderers = [];
  for (const device of devicesIn(root)) {
    if (!RENDERER_TYPE.test(text(device, 'deviceType') || '')) continue;
    const service = children(child(device, 'serviceList'), 'service').find((s) => AV_TRANSPORT.test(text(s, 'serviceType') || ''));
    const controlURL = service ? sameHostUrl(text(service, 'controlURL'), base, location) : null;
    const udn = text(device, 'UDN');
    if (!controlURL || !udn) continue;
    renderers.push({
      udn,
      friendlyName: text(device, 'friendlyName'),
      manufacturer: text(device, 'manufacturer'),
      modelName: text(device, 'modelName'),
      serialNumber: text(device, 'serialNumber'),
      location,
      address: new URL(location).hostname,
      controlURL,
      serviceType: text(service, 'serviceType'),
    });
  }
  return renderers;
}

function sameUdn(a, b) {
  const norm = (u) => String(u || '').trim().toLowerCase().replace(/^uuid:/, '');
  return norm(a) !== '' && norm(a) === norm(b);
}

function sameText(a, b) {
  return typeof a === 'string' && typeof b === 'string' && a.trim() !== '' && a.trim().toLowerCase() === b.trim().toLowerCase();
}

/**
 * The stereo's renderer among those found: the one with the UDN given; else
 * the only one with the stereo's serial number; else, among the Fusion
 * renderers without another serial number, the only one at the stereo's
 * address, else the only one with its name, else the only one.
 * { renderer, by } or { error }.
 */
function pairRenderer(renderers, { udn = null, serial = null, name = null, address = null } = {}) {
  if (udn) {
    const renderer = renderers.find((r) => sameUdn(r.udn, udn));
    return renderer ? { renderer, by: 'udn' } : { error: `renderer ${udn} not found` };
  }
  const known = serial !== null && String(serial).trim() !== '' ? String(serial).trim() : null;
  const serialOf = (r) => (typeof r.serialNumber === 'string' ? r.serialNumber.trim() : '');
  if (known) {
    const hits = renderers.filter((r) => serialOf(r) === known);
    if (hits.length === 1) return { renderer: hits[0], by: 'serial' };
  }
  const fusion = renderers.filter((r) => /\bfusion\b/i.test(r.manufacturer || '') && !(known && serialOf(r) && serialOf(r) !== known));
  if (address) {
    const hits = fusion.filter((r) => r.address === address);
    if (hits.length === 1) return { renderer: hits[0], by: 'address' };
  }
  if (name) {
    const hits = fusion.filter((r) => sameText(r.friendlyName, name));
    if (hits.length === 1) return { renderer: hits[0], by: 'name' };
  }
  if (fusion.length === 1) return { renderer: fusion[0], by: 'only' };
  return { error: fusion.length ? `${fusion.length} Fusion renderers, none of them identified` : 'no Fusion renderer found' };
}

/** An SSDP answer to a search: { location, udn, st, from }, or null. */
function parseAnswer(message, from) {
  const lines = message.split(/\r?\n/);
  if (!/^HTTP\/1\.[01] 200\b/i.test(lines[0] || '')) return null;
  const headers = new Map();
  for (const line of lines.slice(1)) {
    const i = line.indexOf(':');
    if (i > 0) headers.set(line.slice(0, i).trim().toLowerCase(), line.slice(i + 1).trim());
  }
  const location = headers.get('location');
  let url;
  try {
    url = new URL(location);
  } catch (err) {
    return null;
  }
  // Only a description on the host that answered.
  if (url.protocol !== 'http:' || url.hostname !== from) return null;
  const usn = headers.get('usn') || '';
  return { location: url.href, udn: usn.split('::')[0] || null, st: headers.get('st') || null, from };
}

function mSearch(target, st, mx) {
  return Buffer.from([
    'M-SEARCH * HTTP/1.1',
    `HOST: ${target.address}:${target.port}`,
    'MAN: "ssdp:discover"',
    `MX: ${mx}`,
    `ST: ${st}`,
    '', '',
  ].join('\r\n'));
}

/**
 * One HTTP request: { status, headers, body } with the body as text, or a
 * rejection when there is no full answer within timeoutMs.
 */
function request(url, { method = 'GET', headers = {}, body = null, timeoutMs }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(value);
    };
    let req;
    const fail = (err) => {
      finish(err);
      if (req) req.destroy(err);
    };
    try {
      const data = body === null ? null : Buffer.from(body, 'utf8');
      req = http.request(url, {
        method,
        headers: data ? { ...headers, 'Content-Length': data.length } : headers,
        agent: false,
      }, (res) => {
        const chunks = [];
        let size = 0;
        res.on('data', (chunk) => {
          size += chunk.length;
          if (size > MAX_BODY_BYTES) fail(new Error('answer too large'));
          else chunks.push(chunk);
        });
        res.on('error', (err) => finish(err));
        res.on('end', () => finish(null, { status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
      });
      timer = setTimeout(() => fail(new Error(`no answer in ${timeoutMs} ms`)), timeoutMs);
      req.on('error', (err) => finish(err));
      req.end(data || undefined);
    } catch (err) {
      finish(err);
    }
  });
}

/** A SOAP fault's UPnP error: { code, description }, or null. */
function parseFault(xml) {
  const find = (el, name) => {
    if (!el) return null;
    if (el.name === name) return el;
    for (const c of el.children) {
      const hit = find(c, name);
      if (hit) return hit;
    }
    return null;
  };
  const tree = parseXml(xml || '');
  const code = find(tree, 'errorCode');
  if (!code) return null;
  const description = find(tree, 'errorDescription');
  return { code: Number(code.text.trim()) || code.text.trim(), description: description ? description.text.trim() : null };
}

/** DIDL-Lite metadata for one music track at a URL. */
function didl({ title, artist = null, album = null, url, mime }) {
  const tag = (name, value) => (value ? `<${name}>${escapeXml(value)}</${name}>` : '');
  return '<DIDL-Lite xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/" ' +
    'xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/">' +
    '<item id="1" parentID="0" restricted="1">' +
    tag('dc:title', title) + tag('upnp:artist', artist) + tag('upnp:album', album) +
    '<upnp:class>object.item.audioItem.musicTrack</upnp:class>' +
    `<res protocolInfo="http-get:*:${escapeXml(mime)}:*">${escapeXml(url)}</res>` +
    '</item></DIDL-Lite>';
}

/**
 * Finding renderers and playing on them. Every network target can be set:
 *
 * @param {function} addresses  the local IPv4 addresses to search from
 * @param {object} target  where searches go, { address, port }
 * @param {function} createSocket  dgram's, or a stand-in
 */
class Upnp {
  constructor({ addresses = localAddresses, target = SSDP, createSocket = dgram.createSocket, log = () => {}, ...timing } = {}) {
    this.addresses = addresses;
    this.target = target;
    this.createSocket = createSocket;
    this.log = log;
    this.timing = { ...DEFAULTS, ...timing };
  }

  /**
   * Searches for media renderers from each local address, as addresses()
   * lists them, this Upnp's unless another is given: the answers, [{
   * location, udn, st, from }], the latest for each location and UDN, once
   * the search time has passed, or as soon as one makes until(answer) true.
   * MAX_ANSWERS are kept, and as many again that keep(answer) wants.
   */
  search({ until = null, keep = null, addresses = this.addresses } = {}) {
    const { searchMs, resendMs, mx } = this.timing;
    return new Promise((resolve) => {
      const answers = new Map(); // location and UDN -> answer
      const sockets = [];
      let done = false;
      let resend = null;
      let timer = null;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        clearTimeout(resend);
        for (const socket of sockets) {
          try {
            socket.close();
          } catch (err) {
            // Closed already.
          }
        }
        resolve([...answers.values()]);
      };
      const message = mSearch(this.target, RENDERER_TARGET, mx);
      const bound = new Set();
      const send = (socket) => bound.has(socket) && socket.send(message, this.target.port, this.target.address, () => {});
      let from = [];
      try {
        from = addresses();
      } catch (err) {
        this.log(`UPnP: no local addresses: ${err.message}`);
      }
      for (const address of from) {
        const socket = this.createSocket({ type: 'udp4' });
        sockets.push(socket);
        socket.on('error', (err) => {
          bound.delete(socket);
          this.log(`UPnP: search from ${address}: ${err.message}`);
        });
        socket.on('message', (buf, rinfo) => {
          if (done) return;
          const answer = parseAnswer(buf.toString('utf8'), rinfo.address);
          if (!answer) return;
          const key = `${answer.location} ${answer.udn}`;
          const room = answers.size < MAX_ANSWERS || (keep && keep(answer) && answers.size < 2 * MAX_ANSWERS);
          if (answers.has(key) || room) {
            answers.delete(key);
            answers.set(key, answer);
          }
          if (until && until(answer)) finish();
        });
        socket.bind(0, address, () => {
          if (done) return;
          bound.add(socket);
          try {
            socket.setMulticastInterface(address);
          } catch (err) {
            // Unicast targets need none.
          }
          send(socket);
        });
      }
      if (sockets.length === 0) {
        finish();
        return;
      }
      resend = setTimeout(() => sockets.forEach((s) => !done && send(s)), resendMs);
      timer = setTimeout(finish, searchMs);
    });
  }

  /** The renderers a device description lists. */
  async describe(location) {
    const res = await request(location, { timeoutMs: this.timing.describeMs });
    if (res.status !== 200) throw new Error(`description: HTTP ${res.status}`);
    return parseDescription(res.body, location);
  }

  /**
   * The stereo's renderer, discovered again each time: with a UDN, the
   * renderer that has it; without, the one pairRenderer() picks from all
   * those found (MAX_ANSWERS descriptions at most). A location not in
   * `avoid` is preferred. { renderer, by }, or { error }, with the location
   * that failed when there is one: the description of the one answering for
   * the UDN, or of the only location found.
   */
  async find({ udn = null, serial = null, name = null, address = null, avoid = [] } = {}) {
    if (udn) {
      const fresh = (a) => sameUdn(a.udn, udn) && !avoid.includes(a.location);
      const answers = (await this.search({ until: fresh, keep: (a) => sameUdn(a.udn, udn) })).filter((a) => sameUdn(a.udn, udn));
      const answer = answers.reverse().find(fresh) || answers[0];
      if (!answer) return { error: `renderer ${udn} not found` };
      try {
        const paired = pairRenderer(await this.describe(answer.location), { udn });
        return paired.error ? { ...paired, location: answer.location } : paired;
      } catch (err) {
        return { error: `renderer ${udn}: ${err.message}`, location: answer.location };
      }
    }
    const locations = [...new Set((await this.search()).map((a) => a.location))];
    const failed = [];
    const described = await Promise.all(locations.map((location) => this.describe(location).catch((err) => {
      this.log(`UPnP: ${location}: ${err.message}`);
      failed.push(location);
      return [];
    })));
    // One renderer per UDN: the one described last, at a location not in `avoid` if it has one.
    const byUdn = new Map();
    for (const renderer of described.flat()) {
      const key = renderer.udn.toLowerCase();
      const had = byUdn.get(key);
      if (!had || avoid.includes(had.location) || !avoid.includes(renderer.location)) byUdn.set(key, renderer);
    }
    const paired = pairRenderer([...byUdn.values()], { serial, name, address });
    return paired.error && locations.length === 1 && failed.length === 1 ? { ...paired, location: failed[0] } : paired;
  }

  /** Calls an AVTransport action: the answer's body, or an error with its UPnP code (err.upnpCode). */
  async action(renderer, name, args) {
    const params = Object.entries(args).map(([key, value]) => `<${key}>${escapeXml(value)}</${key}>`).join('');
    const body = '<?xml version="1.0" encoding="utf-8"?>' +
      '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">' +
      `<s:Body><u:${name} xmlns:u="${escapeXml(renderer.serviceType)}">${params}</u:${name}></s:Body></s:Envelope>`;
    const res = await request(renderer.controlURL, {
      method: 'POST',
      headers: { 'Content-Type': 'text/xml; charset="utf-8"', SOAPAction: `"${renderer.serviceType}#${name}"` },
      body,
      timeoutMs: this.timing.soapMs,
    });
    if (res.status === 200) return res.body;
    const fault = parseFault(res.body);
    const err = new Error(`${name}: ${fault ? `UPnP error ${fault.code}${fault.description ? ` (${fault.description})` : ''}` : `HTTP ${res.status}`}`);
    err.upnpCode = fault ? fault.code : null;
    throw err;
  }

  stop(renderer) {
    return this.action(renderer, 'Stop', { InstanceID: 0 });
  }

  setUri(renderer, url, metadata) {
    return this.action(renderer, 'SetAVTransportURI', { InstanceID: 0, CurrentURI: url, CurrentURIMetaData: metadata });
  }

  play(renderer) {
    return this.action(renderer, 'Play', { InstanceID: 0, Speed: 1 });
  }
}

module.exports = {
  Upnp,
  pairRenderer,
  sameUdn,
  parseDescription,
  parseAnswer,
  parseFault,
  parseXml,
  decodeEntities,
  didl,
  escapeXml,
  localAddresses,
  request,
  SSDP,
  RENDERER_TARGET,
};
