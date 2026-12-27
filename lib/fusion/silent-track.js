/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 *
 * The track a stereo plays while an alarm is silenced, so that it shows a
 * title with no sound: six minutes of MPEG-1 Layer III frames that hold
 * nothing to hear, at 64 kbit/s, 44.1 kHz, mono. Its tag gives the album,
 * shown under the title, and the picture of the alarm's sound. One track,
 * never updated: a stereo ignores a new title in a stream, and sending its
 * details again restarts the track.
 */

'use strict';

// MPEG-1 Layer III, no CRC, 64 kbit/s, 44.1 kHz, no padding, mono.
const FRAME_HEADER = Buffer.from([0xff, 0xfb, 0x50, 0xc4]);
const FRAME_BYTES = 208; // 144 * 64000 / 44100: 1152 samples, about 26.1 ms; all zeros after the header, which plays nothing
const TRACK_MS = 6 * 60 * 1000;
const FRAMES = Math.ceil((TRACK_MS / 1000) * 44100 / 1152);
const ALBUM = 'Anchor Alarm';

/**
 * The picture frame (APIC) of the ID3v2.3 tag that `bytes` start with, as
 * it is, or null: none, or a tag whose frames cannot be copied as they are.
 */
function pictureFrame(bytes) {
  if (bytes.length < 10 || bytes.toString('latin1', 0, 3) !== 'ID3' || bytes[3] !== 3 || bytes[5] !== 0) return null;
  const end = Math.min(bytes.length, 10 + ((bytes[6] << 21) | (bytes[7] << 14) | (bytes[8] << 7) | bytes[9]));
  for (let at = 10; at + 10 <= end;) {
    const id = bytes.toString('latin1', at, at + 4);
    if (!/^[A-Z0-9]{4}$/.test(id)) return null; // the padding
    const next = at + 10 + bytes.readUInt32BE(at + 4);
    if (next > end) return null;
    if (id === 'APIC') return bytes.readUInt16BE(at + 8) === 0 ? bytes.subarray(at, next) : null;
    at = next;
  }
  return null;
}

/** An ID3v2.3 text frame, in ISO-8859-1. */
function textFrame(id, text) {
  const body = Buffer.from(`\u0000${text}`, 'latin1');
  const head = Buffer.alloc(10);
  head.write(id, 0, 'latin1');
  head.writeUInt32BE(body.length, 4);
  return Buffer.concat([head, body]);
}

/** The track, with the album, and the picture of the tag that `pictureFrom` (a sound file's bytes) starts with, if any. */
function silentTrack(pictureFrom) {
  const picture = pictureFrame(pictureFrom);
  const frames = Buffer.concat([textFrame('TALB', ALBUM), ...(picture ? [picture] : [])]);
  const size = frames.length;
  const tag = Buffer.from([0x49, 0x44, 0x33, 3, 0, 0, (size >> 21) & 0x7f, (size >> 14) & 0x7f, (size >> 7) & 0x7f, size & 0x7f]);
  const audio = Buffer.alloc(FRAMES * FRAME_BYTES);
  for (let i = 0; i < FRAMES; i++) FRAME_HEADER.copy(audio, i * FRAME_BYTES);
  return Buffer.concat([tag, frames, audio]);
}

module.exports = { silentTrack, pictureFrame, FRAMES, FRAME_BYTES, TRACK_MS };
