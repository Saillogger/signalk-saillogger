'use strict';

/** An NMEA 0183 sentence from its body ('CDDSC,...'), with its checksum. */
function nmea(body) {
  let sum = 0;
  for (let i = 0; i < body.length; i++) sum ^= body.charCodeAt(i);
  return `$${body}*${sum.toString(16).toUpperCase().padStart(2, '0')}`;
}

module.exports = { nmea };
