/*  src/utils.js  ───────────────────────────────────────────────────────────
 *  Shared helpers for the MRCP demo server
 *  – robust safe_write()
 *  – random-int helper
 *  – G.711 µ-law  & A-law  ↔︎ 16-bit linear PCM converters
 *  ---------------------------------------------------------------------- */

require('magic-globals');               // provides __stack
const path = require('path');
const { logger, debug, info, warn, error } = require('./logger');

const FILENAME = 'utils.js';

/* ──────────────────────────────────────────────────────────────
 * 1) Robust socket write with diagnostics
 * ──────────────────────────────────────────────────────────── */
function safe_write (sock, data) {
  // sanity checks
  if (!sock) {
    error(FILENAME, 18, 'safe_write: socket is undefined');
    return;
  }
  // writable checks; 'closed' may not exist on all Node versions
  if (sock.writableEnded || sock.destroyed || (typeof sock.closed !== 'undefined' && sock.closed)) {
    warn(FILENAME, 23, 'safe_write: socket not writable – skip write', {
      writableEnded: !!sock.writableEnded,
      destroyed: !!sock.destroyed,
      closed: typeof sock.closed !== 'undefined' ? !!sock.closed : undefined
    });
    return;
  }
  // payload check
  const isBuf = Buffer.isBuffer(data);
  const hasLength = (data && typeof data.length === 'number');
  if (!data || (hasLength && data.length === 0)) {
    error(FILENAME, 33, 'safe_write: zero-length payload', {
      data_type: typeof data,
      data_length: hasLength ? data.length : undefined
    });
    return;
  }

  // short preview for the log
  try {
    const byteLen = isBuf ? data.length : Buffer.byteLength(String(data));
    const raw = (typeof data === 'string') ? data : String(data).slice(0, 60);
    const preview = raw.replace(/\r\n/g, '⏎');
    debug(FILENAME, 43, 'safe_write preview', {
      bytes: byteLen,
      preview: preview,
      is_buffer: isBuf
    });
  } catch (e) {
    debug(FILENAME, 49, 'safe_write: preview failed', {
      error: e && e.message ? e.message : String(e),
      data_type: typeof data
    });
  }

  // perform write with back-pressure handling
  try {
    const ok = sock.write(data);
    if (!ok) {
      warn(FILENAME, 58, 'safe_write: write() returned false – buffer full', {
        socket_writable: !!sock.writable,
        buffer_size: (typeof sock.writableLength === 'number') ? sock.writableLength : undefined
      });
      sock.once('drain', function onDrain () {
        debug(FILENAME, 63, 'socket drain – send resumed');
      });
    } else {
      const bytes = isBuf ? data.length : Buffer.byteLength(String(data));
      debug(FILENAME, 66, 'safe_write: data sent successfully', { bytes });
    }
  } catch (e) {
    error(FILENAME, 71, 'safe_write threw exception', {
      error: e && e.message ? e.message : String(e),
      stack: e && e.stack ? e.stack : undefined,
      socket_state: {
        writable: !!sock.writable,
        destroyed: !!sock.destroyed
      }
    });
  }
}

/* ──────────────────────────────────────────────────────────────
 * 2) Misc helpers
 * ──────────────────────────────────────────────────────────── */
/**
 * Returns a random integer in [0 … max-1].
 * NB: For max ≥ 2^53 the resolution of Math.random() becomes coarse.
 */
function gen_random_int (max) {
  if (!(max > 0)) {
    warn(FILENAME, 89, 'gen_random_int: invalid max value', { max: max });
    return 0;
  }
  const result = Math.floor(Math.random() * max);
  debug(FILENAME, 93, 'generated random int', { max: max, result: result });
  return result;
}

/* ──────────────────────────────────────────────────────────────
 * 3) G.711 µ-law & A-law  ←→ 16-bit linear PCM
 *    (fixed for correct sign/offset and proper clamping)
 * ──────────────────────────────────────────────────────────── */
const BIAS = 0x84;       // 132
const CLIP = 32635;

/* —— 3-a  A-law ———————————————————————————————————————— */
/**
 * Fast arithmetic decoder (ITU-T G.711 §A.2)
 * Includes small-signal +8 offset for seg 0.
 */
function alaw2linear (a) {
  a ^= 0x55;                                   // restore even bit inversion
  let t = (a & 0x0F) << 4;                     // quantized mantissa
  const seg = (a & 0x70) >> 4;                 // segment
  if (seg) t = (t + 0x100) << (seg - 1);
  else     t += 8;                              // small-signal offset
  return (a & 0x80) ?  t : -t;
}

/**
 * Canonical ITU-T G.711 A-law encoder with proper clamping.
 */
function linear2alaw (pcm) {
  let sign = 0;
  if (pcm < 0) { sign = 0x80; pcm = -pcm; }
  if (pcm > CLIP) pcm = CLIP;

  // search for the segment
  let seg = 0;
  for (let mask = 0x4000; (pcm & mask) === 0 && seg < 7; seg++, mask >>= 1) {}

  // combine the code word
  const aval = seg >= 1
    ? ((seg << 4) | ((pcm >> (seg + 3)) & 0x0F))
    : ((pcm >> 4) & 0x0F);

  return (aval ^ (sign ? 0xD5 : 0x55)) & 0xFF;
}

/* helpers for bulk buffer ⇄ PCM16 (A-law) */
function alawBufferToPcm16 (buf) {
  if (!Buffer.isBuffer(buf)) {
    error(FILENAME, 135, 'alawBufferToPcm16: input is not a buffer', {
      input_type: typeof buf
    });
    throw new Error('Input must be a Buffer');
  }

  debug(FILENAME, 141, 'converting A-law buffer to PCM16', {
    input_bytes: buf.length,
    output_bytes: buf.length * 2
  });

  const out = Buffer.allocUnsafe(buf.length * 2);
  for (let i = 0; i < buf.length; i++) {
    out.writeInt16LE(alaw2linear(buf[i]), i << 1);
  }
  return out;
}

function pcm16BufferToAlaw (buf) {
  if (!Buffer.isBuffer(buf)) {
    error(FILENAME, 153, 'pcm16BufferToAlaw: input is not a buffer', {
      input_type: typeof buf
    });
    throw new Error('Input must be a Buffer');
  }
  if (buf.length & 1) {
    error(FILENAME, 160, 'pcm16BufferToAlaw: PCM16 buffer length must be even', {
      length: buf.length
    });
    throw new Error('PCM16 buffer length must be even');
  }

  debug(FILENAME, 166, 'converting PCM16 buffer to A-law', {
    input_bytes: buf.length,
    output_bytes: buf.length >> 1
  });

  const out = Buffer.allocUnsafe(buf.length >> 1);
  for (let i = 0; i < out.length; i++) {
    out[i] = linear2alaw(buf.readInt16LE(i << 1));
  }
  return out;
}

/* —— 3-b  µ-law ———————————————————————————————————————— */
const EXP_LUT_LINEAR2U = new Uint8Array(256).map(function (_ , i) {
  return (i < 2) ? 0 :
         (i < 4) ? 1 :
         (i < 8) ? 2 :
         (i < 16) ? 3 :
         (i < 32) ? 4 :
         (i < 64) ? 5 :
         (i < 128) ? 6 : 7;
});

const EXP_LUT_ULAW2LIN = [0, 132, 396, 924, 1980, 4092, 8316, 16764];

function linear2ulaw (pcm) {
  let sign = 0;
  if (pcm < 0) { sign = 0x80; pcm = -pcm; }
  if (pcm > CLIP) pcm = CLIP;
  pcm += BIAS;

  const exponent = EXP_LUT_LINEAR2U[(pcm >> 7) & 0xFF];
  const mantissa = (pcm >> (exponent + 3)) & 0x0F;
  let uval = ~(sign | (exponent << 4) | mantissa) & 0xFF;
  if (uval === 0) uval = 0x02;                 // CCITT trap
  return uval;
}

function ulaw2linear (u) {
  u = ~u & 0xFF;
  const sign     =  u & 0x80;
  const exponent = (u >> 4) & 0x07;
  const mantissa =  u & 0x0F;
  let sample     = EXP_LUT_ULAW2LIN[exponent] + (mantissa << (exponent + 3));
  return sign ? -sample : sample;              // correct sign
}

function ulawBufferToPcm16 (buf) {
  if (!Buffer.isBuffer(buf)) {
    error(FILENAME, 206, 'ulawBufferToPcm16: input is not a buffer', {
      input_type: typeof buf
    });
    throw new Error('Input must be a Buffer');
  }

  debug(FILENAME, 212, 'converting µ-law buffer to PCM16', {
    input_bytes: buf.length,
    output_bytes: buf.length * 2
  });

  const out = Buffer.allocUnsafe(buf.length * 2);
  for (let i = 0; i < buf.length; i++) {
    out.writeInt16LE(ulaw2linear(buf[i]), i << 1);
  }
  return out;
}

function pcm16BufferToUlaw (buf) {
  if (!Buffer.isBuffer(buf)) {
    error(FILENAME, 224, 'pcm16BufferToUlaw: input is not a buffer', {
      input_type: typeof buf
    });
    throw new Error('Input must be a Buffer');
  }
  if (buf.length & 1) {
    error(FILENAME, 231, 'pcm16BufferToUlaw: PCM16 buffer length must be even', {
      length: buf.length
    });
    throw new Error('PCM16 buffer length must be even');
  }

  debug(FILENAME, 237, 'converting PCM16 buffer to µ-law', {
    input_bytes: buf.length,
    output_bytes: buf.length >> 1
  });

  const out = Buffer.allocUnsafe(buf.length >> 1);
  for (let i = 0; i < out.length; i++) {
    out[i] = linear2ulaw(buf.readInt16LE(i << 1));
  }
  return out;
}

// Enhanced filename helper with debug logging
function getFilename () {
  try {
    const filename = path.basename(__stack[1].getFileName());
    debug(FILENAME, 251, 'retrieved filename from stack', { filename: filename });
    return filename;
  } catch (e) {
    warn(FILENAME, 254, 'failed to get filename from stack, using fallback', {
      error: e && e.message ? e.message : String(e)
    });
    return 'unknown.js';
  }
}

/* ──────────────────────────────────────────────────────────────
 * 4) Exports
 * ──────────────────────────────────────────────────────────── */
const exported = {
  // quick filename for logging
  filename: getFilename,

  // core helpers
  safe_write,
  gen_random_int,

  // DSP converters
  // µ-law
  linear2ulaw,
  ulaw2linear,
  ulawBufferToPcm16,
  pcm16BufferToUlaw,
  // A-law
  linear2alaw,
  alaw2linear,
  alawBufferToPcm16,
  pcm16BufferToAlaw
};

module.exports = exported;

// Log module initialization (after exports so count is correct)
info(FILENAME, 280, 'utils module loaded', {
  codecs_available: ['G.711 µ-law', 'G.711 A-law'],
  functions_exported: Object.keys(module.exports).length
});
