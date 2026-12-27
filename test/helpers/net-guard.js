'use strict';

/*
 * Loaded before every test file (see package.json). A test may listen only
 * on loopback, never on the local API's port; may connect over TCP (http,
 * https and fetch included) only to loopback; may look up no name but
 * localhost, and that only with dns.lookup; may bind UDP only to a loopback
 * address, never the mDNS port, and join no multicast group; and may send
 * UDP only to loopback. A UDP socket that sends or connects unbound is bound
 * to loopback first. Anything else throws, or fails the connection, and
 * fails the test file.
 */

const net = require('net');
const dgram = require('dgram');
const dns = require('dns');
const { LOCAL_API_PORT } = require('../../lib/constants');

const MDNS_PORT = 5353;
const refused = [];

function isLoopback(host) {
  const h = String(host).replace(/^\[|\]$/g, '').replace(/%.*$/, '');
  return /^127(\.\d{1,3}){3}$/.test(h) || h === 'localhost' || h === '::1' || /^::ffff:127(\.\d{1,3}){3}$/i.test(h);
}

function refusal(what) {
  const message = `test network guard: ${what} refused`;
  refused.push(message);
  return new Error(message);
}

function refuse(what) {
  throw refusal(what);
}

/** The port and host of listen()'s arguments, or null for a pipe or a handle, as net tells them apart. */
function listenTarget([first, second]) {
  if (first && typeof first === 'object') {
    if (first._handle || first.handle || typeof first.fd === 'number') return null;
    if (first.path && !('port' in first)) return null;
    return { port: first.port, host: first.host };
  }
  if (typeof first === 'string' && !/^\d+$/.test(first)) return null;
  return { port: first, host: typeof second === 'string' ? second : undefined };
}

const { listen } = net.Server.prototype;
net.Server.prototype.listen = function guardedListen(...args) {
  const target = listenTarget(args);
  if (target) {
    if (Number(target.port) === LOCAL_API_PORT) refuse(`listening on port ${LOCAL_API_PORT}`);
    if (target.host === undefined || !isLoopback(target.host)) refuse(`listening on ${target.host === undefined ? 'every address' : target.host}`);
  }
  return listen.apply(this, args);
};

// ---- TCP ----

/** connect()'s arguments as [options, callback]; net.connect() hands them over as such an array. */
function connectArgs(args) {
  if (Array.isArray(args[0])) return [args[0][0] || {}, typeof args[0][1] === 'function' ? args[0][1] : null];
  const last = args[args.length - 1];
  const callback = typeof last === 'function' ? last : null;
  if (args[0] && typeof args[0] === 'object') return [args[0], callback];
  if (typeof args[0] === 'string' && !/^\d+$/.test(args[0])) return [{ path: args[0] }, callback];
  return [{ port: args[0], host: typeof args[1] === 'string' ? args[1] : undefined }, callback];
}

/** `lookup`, or dns.lookup as it is when called, refusing any address but loopback. */
function loopbackLookup(lookup) {
  return function guardedConnectLookup(hostname, options, callback) {
    const done = typeof options === 'function' ? options : callback;
    (lookup || dns.lookup)(hostname, typeof options === 'function' ? {} : options, (err, address, family) => {
      if (err) {
        done(err);
        return;
      }
      const outside = (Array.isArray(address) ? address.map((a) => a.address) : [address]).find((a) => !isLoopback(a));
      if (outside !== undefined) done(refusal(`TCP to ${hostname} (${outside})`));
      else done(null, address, family);
    });
  };
}

const { connect: tcpConnect } = net.Socket.prototype;
net.Socket.prototype.connect = function guardedTcpConnect(...args) {
  const [options, callback] = connectArgs(args);
  if (options.path) return tcpConnect.apply(this, args); // a pipe, as net tells it
  const host = String(options.host || 'localhost');
  if (net.isIP(host.replace(/^\[|\]$/g, ''))) {
    if (!isLoopback(host)) refuse(`TCP to ${host}`);
    return tcpConnect.apply(this, args);
  }
  const guarded = { ...options, lookup: loopbackLookup(options.lookup) };
  return callback ? tcpConnect.call(this, guarded, callback) : tcpConnect.call(this, guarded);
};

// ---- DNS ----

/** Whether looking `hostname` up stays on this machine: localhost, or an IP literal. */
function staysLocal(hostname) {
  return !hostname || (typeof hostname === 'string' && (/^localhost\.?$/i.test(hostname) || net.isIP(hostname) !== 0));
}

for (const api of [dns, dns.promises]) {
  const { lookup, lookupService } = api;
  api.lookup = function guardedLookup(hostname, ...rest) {
    if (!staysLocal(hostname)) refuse(`looking up ${hostname}`);
    return lookup.call(this, hostname, ...rest);
  };
  api.lookupService = function guardedLookupService(address, ...rest) {
    if (!isLoopback(address)) refuse(`looking up ${address}`);
    return lookupService.call(this, address, ...rest);
  };
}
// The resolver functions query a DNS server, whatever the name.
for (const target of [dns, dns.promises, dns.Resolver.prototype, dns.promises.Resolver.prototype]) {
  for (const key of Object.getOwnPropertyNames(target)) {
    if (/^(resolve\w*|reverse)$/.test(key) && typeof target[key] === 'function') {
      target[key] = function guardedResolve(name) {
        refuse(`resolving ${name}`);
      };
    }
  }
}

// ---- UDP ----

const bound = new WeakSet(); // sockets bound, or binding
const { bind, send, connect } = dgram.Socket.prototype;
dgram.Socket.prototype.bind = function guardedBind(...args) {
  // bind([port][, address][, callback]) or bind(options[, callback])
  const [first, second] = args;
  const options = first && typeof first === 'object' ? first : { port: first, address: typeof second === 'string' ? second : undefined };
  if (Number(options.port) === MDNS_PORT) refuse(`binding UDP port ${MDNS_PORT}`);
  if (options.address === undefined || options.address === '') refuse('binding UDP to every address');
  if (!isLoopback(options.address)) refuse(`binding UDP to ${options.address}`);
  const result = bind.apply(this, args);
  bound.add(this);
  return result;
};

/** Binds a socket not bound yet to loopback, where send() and connect() would bind it to every address. */
function bindToLoopback(socket) {
  if (!bound.has(socket)) socket.bind({ port: 0, address: socket.type === 'udp6' ? '::1' : '127.0.0.1', exclusive: true });
}

dgram.Socket.prototype.send = function guardedSend(...args) {
  // send(msg[, offset, length], port[, address][, callback])
  const address = typeof args[1] === 'number' && typeof args[2] === 'number' ? args[4] : args[2];
  if (typeof address === 'string' && !isLoopback(address)) refuse(`UDP to ${address}`);
  bindToLoopback(this);
  return send.apply(this, args);
};
dgram.Socket.prototype.connect = function guardedConnect(port, address, ...rest) {
  if (typeof address === 'string' && !isLoopback(address)) refuse(`UDP to ${address}`);
  bindToLoopback(this);
  return connect.call(this, port, address, ...rest);
};
dgram.Socket.prototype.addMembership = function guardedAddMembership(group) {
  refuse(`joining multicast group ${group}`);
};
dgram.Socket.prototype.addSourceSpecificMembership = function guardedAddSourceSpecificMembership(source, group) {
  refuse(`joining multicast group ${group}`);
};

process.on('exit', () => {
  if (refused.length === 0) return;
  process.stderr.write(`${refused.join('\n')}\n`);
  process.exitCode = 1;
});

module.exports = { isLoopback, refused };
