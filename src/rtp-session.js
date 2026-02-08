// /*  src/rtp_session.js
//  *  Emits clean audio + payload type (PT) for inbound packets.
//  *  - Backwards compatible: rtpSession.on('data', (audio /*, pt */) => {})
//  *  - Optional "learn on first RX" so early packets aren't dropped.
//  *  - Simple send_payload() for outbound (μ-law/PCMA/etc.).
//  */

const dgram = require('dgram');

class RtpSession {
  /**
   * @param {dgram.Socket} socket  a *BOUND* udp socket
   * @param {number|string} id     debug id
   * @param {object} [opts]
   * @param {boolean} [opts.learn_on_first_rx=true]  learn remote tuple from first packet
   */
  constructor(socket, id = 0, opts = {}) {
    if (!socket || typeof socket.send !== 'function') {
      throw new TypeError('RtpSession: first argument must be a bound dgram.Socket');
    }

    this._sock = socket;
    this.id = id;
    this.learn_on_first_rx = opts.learn_on_first_rx !== false; // default true

    const a = socket.address();
    this.local_ip = a.address;
    this.local_port = a.port;

    // Runtime state
    this._remote_ip = undefined;
    this._remote_port = undefined;

    this._payloadType = 0;      // default PT=0 (PCMU)
    this._ssrc = 0x12345678;
    this._seq = 0;
    this._ts = 0;
    this._clockRate = 8000;     // Hz (PCMU/PCMA)
    this._ptimeMs = 20;         // ms
    this._samplesPerPacket = 160; // 20ms @ 8kHz
    this.activity_ts = Date.now();
    this.last_rx_pt = undefined;

    // RTP header template: V=2, P=0, X=0, CC=0 ; M|PT set per packet
    this._hdrTemplate = Buffer.alloc(12);
    this._hdrTemplate[0] = 0x80;

    // Inbound RTP
    socket.on('message', (msg, rinfo) => {
      if (!msg || msg.length < 12) return; // not RTP

      // Learn tuple on first packet if not set yet
      if (!this._remote_ip || !this._remote_port) {
        if (this.learn_on_first_rx) {
          this._remote_ip = rinfo.address;
          this._remote_port = rinfo.port;
        }
      }

      // Drop packets from unexpected tuple (once we know it)
      if (this._remote_ip && this._remote_port) {
        if (rinfo.address !== this._remote_ip || rinfo.port !== this._remote_port) {
          return;
        }
      }

      // Parse RTP header (RFC3550)
      const vpxcc = msg[0];
      const version = (vpxcc & 0xC0) >>> 6;
      if (version !== 2) return;

      const cc = (vpxcc & 0x0F);
      const x  = (vpxcc & 0x10) !== 0;     // extension
      // const m  = (msg[1] & 0x80) !== 0; // marker if you ever need it
      const pt = (msg[1] & 0x7F);          // payload type (0..127)

      // header length = 12 + 4*CC + extension (if any)
      let headerLen = 12 + (cc * 4);
      if (x) {
        if (msg.length < headerLen + 4) return;
        const extLenWords = msg.readUInt16BE(headerLen + 2); // # of 32-bit words
        headerLen += 4 + (extLenWords * 4);
        if (msg.length < headerLen) return;
      }
      if (msg.length <= headerLen) return;

      const payload = msg.subarray(headerLen);
      this.last_rx_pt = pt;
      this.activity_ts = Date.now();

      // IMPORTANT: emit audio + PT (2nd arg). Old listeners ignore extra args.
      this._sock.emit('data', payload, pt);
    });
  }

  /**
   * Initialize remote tuple and codec parameters (call after SDP).
   *
   * @param {object} opts
   *   remote_ip      {string}  remote RTP host
   *   remote_port    {number}  remote RTP port
   *   payload_type   {number}  e.g. 0=PCMU, 8=PCMA, 101=DTMF
   *   ssrc           {number}  optional; random if omitted
   *   ptime          {number}  optional packetization time in ms
   *   clockRate      {number}  optional codec clock rate (Hz)
   */
  setup(opts = {}) {
    if (!opts.remote_ip || !opts.remote_port) {
      throw new Error('RtpSession.setup: remote_ip and remote_port are mandatory');
    }
    this._remote_ip = opts.remote_ip;
    this._remote_port = opts.remote_port;

    this._payloadType = (opts.payload_type != null) ? (opts.payload_type | 0) : 0;
    this._ssrc = (opts.ssrc != null) ? (opts.ssrc >>> 0) : (Math.random() * 0xFFFFFFFF) >>> 0;

    if (opts.clockRate) this._clockRate = opts.clockRate | 0;
    if (opts.ptime) this._ptimeMs = opts.ptime | 0;
    this._samplesPerPacket = Math.max(1, Math.round(this._clockRate * (this._ptimeMs / 1000)));

    // Rebuild static header fields
    this._hdrTemplate = Buffer.alloc(12);
    this._hdrTemplate[0] = 0x80; // V=2, P=0, X=0, CC=0
    this._hdrTemplate[1] = this._payloadType & 0x7f; // M bit set per packet
    this._hdrTemplate.writeUInt32BE(this._ssrc >>> 0, 8);

    // Randomize seq/timestamp
    this._seq = (Math.random() * 0x10000) & 0xffff;
    this._ts = (Math.random() * 0x100000000) >>> 0;
  }

  /**
   * Send one RTP packet.
   *
   * @param {Buffer}  payload         Encoded audio (e.g. PCMU 160B for 20ms)
   * @param {boolean} [marker=false]  M bit (true at start of talkspurt)
   * @param {number}  [ptOverride]    override PT for this packet
   */
  send_payload(payload, marker = false, ptOverride) {
    if (!this._remote_ip) {
      throw new Error('RtpSession.send_payload: call setup() first');
    }
    if (!Buffer.isBuffer(payload)) {
      throw new TypeError('RtpSession.send_payload: payload must be a Buffer');
    }

    const hdr = Buffer.from(this._hdrTemplate);
    const pt = (ptOverride != null ? ptOverride : this._payloadType) & 0x7f;

    hdr[1] = (marker ? 0x80 : 0x00) | pt;
    hdr.writeUInt16BE(this._seq & 0xffff, 2);
    hdr.writeUInt32BE(this._ts >>> 0, 4);

    const packet = Buffer.concat([hdr, payload]);
    this._sock.send(packet, this._remote_port, this._remote_ip);

    // Advance seq/ts. For G.711, payload.length == samples.
    const step = (pt === 0 || pt === 8) ? payload.length : this._samplesPerPacket;
    this._seq = (this._seq + 1) & 0xffff;
    this._ts  = (this._ts + (step >>> 0)) >>> 0;
    this.activity_ts = Date.now();
  }

  /* ------- convenience to keep existing code working ------- */
  close() { try { this._sock.close(); } catch {} }
  remove_all_listeners() { this._sock.removeAllListeners(); }
  on(evt, cb)  { this._sock.on(evt, cb); }
  once(evt, cb){ this._sock.once(evt, cb); }
  off(evt, cb) { this._sock.off?.(evt, cb); }
  removeListener(evt, cb) { this._sock.removeListener?.(evt, cb); }
}

module.exports = RtpSession;
