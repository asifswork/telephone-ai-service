// src/actors/sip_server.js
require('magic-globals');
const { spawn, dispatch } = require('nact');
const crypto = require('crypto');

const sip        = require('sip');
const uuid_v4    = require('uuid').v4;
const Deque      = require('collections/deque');
const _          = require('lodash');
const mrcp_utils = require('../utils/mrcp_utils');

const { logger, log: winLog } = require('../logger.js');
const u          = require('../utils.js');
const rtp_utils  = require('../rtp_utils.js');

const MT         = require('../message_types.js');
const registrar  = require('../registrar.js');
const config     = require('config');
const telemetry  = require('../telemetry.js');

const FILE = u.filename();

// ---- logging helper (keeps your structured shape) -----------------------
let __lineCounter = 0;
const nextLine = () => (++__lineCounter);
const log = (level, entity, msg, extra = {}) => {
  const line = nextLine();
  winLog(line, level, entity, `(${FILE}:${line}) ${msg}`, extra);
};

// ---- codecs we genuinely support here -----------------------------------
const SUPPORTED_CODECS = {
  '0': { name: 'PCMU', clock_rate: 8000, description: 'G.711 µ-law' },
  '8': { name: 'PCMA', clock_rate: 8000, description: 'G.711 A-law' },
  // keep others commented until you actually wire encoders/decoders
  // '18': { name: 'G729', clock_rate: 8000, description: 'G.729' },
  // '11': { name: 'L16', clock_rate: 44100, description: 'Linear PCM' }
};

// ---- service stats -------------------------------------------------------
const stats = {
  totalCalls: 0,
  activeCalls: 0,
  rtpSessions: 0,
  startTime: Date.now()
};

const rstring = () => Math.floor(Math.random() * 1e6).toString();

const get_transport = (uri) => {
  const arr = uri.split(';');
  for (let i = 0; i < arr.length; i++) {
    const item = arr[i];
    if (item.indexOf('=') < 0) continue;
    const [key, val] = item.split('=');
    if (key.toLowerCase() === 'transport') return val;
  }
  return 'udp';
};

const select_best_codec = (offered_payloads) => {
  // strict priority order
  const priority = ['0', '8']; // PCMU > PCMA
  for (const p of priority) {
    if (offered_payloads.includes(p)) return p;
  }
  return null;
};

// OPTIONS capability SDP (simple and conservative)
const gen_capabilities_sdp = (local_ip, mrcp_port) => {
  const session_id = Date.now();
  const cap_rtp_port = config.capabilities_rtp_port || config.rtp_lo_port;
  return [
    'v=0',
    `o=mrcp_server ${session_id} 1 IN IP4 ${local_ip}`,
    's=MRCP Server',
    `c=IN IP4 ${local_ip}`,
    't=0 0',
    `m=application ${mrcp_port} TCP/MRCPv2 1`,
    'a=setup:passive',
    'a=connection:new',
    'a=resource:speechrecog',
    'a=resource:speechsynth',
    'a=cmid:1',
    `m=audio ${cap_rtp_port} RTP/AVP 0 8`,
    'a=rtpmap:0 PCMU/8000',
    'a=rtpmap:8 PCMA/8000',
    'a=recvonly',
    'a=mid:1'
  ].join('\r\n') + '\r\n';
};

const log_sdp_matcher_failure = (uuid, offer_sdp, data) => {
  log('error', uuid, 'SDP Matching failed', {
    remote_ip: data.remote_ip,
    remote_rtp_port: data.remote_rtp_port,
    rtp_payloads: data.rtp_payloads,
    resource: data.resource,
    connection: data.connection,
    rawSdp: offer_sdp
  });
};

// ---- incoming INVITE processing -----------------------------------------
const process_incoming_call = (uuid, state, req, actor_id) => {
  stats.totalCalls++;
  stats.activeCalls++;

  const traceId = crypto.randomBytes(8).toString('hex');
  telemetry.onCallStart({ uuid, from: req.headers.from?.uri, traceId });

  log('info', uuid, 'got new call', {
    from: req.headers.from.uri,
    trace_id: traceId,
    totalCalls: stats.totalCalls,
    activeCalls: stats.activeCalls
  });

  if (!req.content || req.content === '') {
    const rs = 400, rr = 'No SDP (Delayed Media Not Acceptable)';
    state.sip_stack.send(sip.makeResponse(req, rs, rr));
    log('info', uuid, `refused with ${rs} ${rr}`);
    stats.activeCalls--;
    telemetry.onCallEnd(uuid, rr);
    return;
  }

  const data = {
    uuid,
    trace_id: traceId,
    sip_req: req,
    peer: req.headers.from.uri,
    created_at: Date.now(),            // <-- NEW: session birth time
    media_started: false               // <-- NEW: set true on first RTP
  };
  registrar[uuid] = data;

  // SDP session book-keeping
  data.sdp_session = mrcp_utils.sdp_session_manager.createSession(uuid);
  log('info', uuid, `Created SDP session: ${data.sdp_session.session_id}`);

  const offer_sdp = mrcp_utils.parse_sdp(req.content);
  log('debug', uuid, 'Parsed SDP successfully', {
    hasAudio: !!offer_sdp.audio,
    hasApplication: !!offer_sdp.application
  });

  if (!mrcp_utils.offer_sdp_matcher(offer_sdp, data)) {
    log_sdp_matcher_failure(uuid, offer_sdp, data);
    const rs = 400, rr = 'Invalid SDP For Speech Service';
    state.sip_stack.send(sip.makeResponse(req, rs, rr));
    stats.activeCalls--;
    telemetry.onCallEnd(uuid, rr);
    return;
  }

  // Codec decision
  const selected_payload = select_best_codec(data.rtp_payloads);
  if (!selected_payload) {
    const supported_list = Object.keys(SUPPORTED_CODECS)
      .map(k => SUPPORTED_CODECS[k].description).join(', ');
    const rs = 415, rr = `Unsupported Media Type (Supported: ${supported_list})`;
    state.sip_stack.send(sip.makeResponse(req, rs, rr));
    log('info', uuid, `refused with ${rs} ${rr}`, {
      offeredPayloads: data.rtp_payloads,
      supportedCodecs: supported_list
    });
    stats.activeCalls--;
    telemetry.onCallEnd(uuid, rr);
    return;
  }

  data.selected_payload = selected_payload;
  data.selected_codec   = SUPPORTED_CODECS[selected_payload];
  log('info', uuid, `Selected codec: ${data.selected_codec.description} (payload ${selected_payload})`);

  // Resource check
  if (data.resource !== 'speechsynth' && data.resource !== 'speechrecog') {
    const rs = 415, rr = 'Unsupported Resource (Supported: speechsynth, speechrecog)';
    state.sip_stack.send(sip.makeResponse(req, rs, rr));
    log('info', uuid, `refused with ${rs} ${rr}`, { requestedResource: data.resource });
    stats.activeCalls--;
    telemetry.onCallEnd(uuid, rr);
    return;
  }

  // RTP session allocation
  const rtp_session_index = state.free_rtp_sessions.shift();
  if (rtp_session_index === undefined) {
    const rs = 500, rr = 'No RTP Port Available';
    state.sip_stack.send(sip.makeResponse(req, rs, rr));
    log('error', uuid, `refused with ${rs} ${rr}`, {
      activeCallsCount: Object.keys(registrar).length,
      freeRtpSessions: state.free_rtp_sessions.length
    });
    stats.activeCalls--;
    telemetry.onCallEnd(uuid, rr);
    return;
  }
  log('info', uuid, `allocated rtp_session ${rtp_session_index}`, {
    remainingFreeSessions: state.free_rtp_sessions.length
  });

  const rtp_session = state.rtp_sessions[rtp_session_index];

  // ---- RTP session setup & guards ---------------------------------------
  rtp_session.setup({
    remote_ip:   data.remote_ip,
    remote_port: data.remote_rtp_port,
    payload_type: parseInt(selected_payload, 10),
    codec:        data.selected_codec,
    ssrc:         u.gen_random_int(0xffffffff)
  });

  // Initialize activity & created stamps to avoid "undefined math"
  rtp_session.activity_ts = Date.now();
  rtp_session.created_at  = Date.now();

  // One-shot "first packet" detector => marks media_started then detaches
  const firstPacketHandler = function(payload, pt) {
    if (!data.media_started) {
      data.media_started = true;
      rtp_session.activity_ts = Date.now();
      telemetry.onRtpActivity(uuid, rtp_session.activity_ts);
      log('info', uuid, `RTP media detected (PT=${pt})`);
    }
    // remove this one-shot listener from the underlying socket emitter
    if (typeof this.removeListener === 'function') {
      this.removeListener('data', firstPacketHandler);
    }
  };
  rtp_session.on('data', firstPacketHandler);

  // Copy back references
  data.local_ip   = rtp_session.local_ip;
  data.local_port = rtp_session.local_port;
  data.rtp_session = rtp_session;

  registrar[uuid] = data;
  log('info', uuid, `added to registrar. Total active calls: ${Object.keys(registrar).length}`);

  // 100 Trying
  {
    const rs = 100, rr = 'Trying';
    state.sip_stack.send(sip.makeResponse(req, rs, rr));
    log('info', uuid, `accepted with ${rs} ${rr}`);
  }

  // Kick MRCP side
  dispatch(state.mrcp_server, { type: MT.SESSION_CREATED, sender: actor_id, data });
};

// ---- in-dialog requests --------------------------------------------------
const process_in_dialog_request = (uuid, state, req) => {
  if (req.method === 'ACK') {
    log('debug', uuid, 'received ACK');
    return;
  }

  if (req.method !== 'INVITE' && req.method !== 'BYE') {
    const rs = 200, rr = 'OK';
    const res = sip.makeResponse(req, rs, rr);
    log('info', uuid, `unexpected in-dialog ${req.method}. Sending default ${rs} ${rr} reply`);
    state.sip_stack.send(res);
    return;
  }

  if (req.method === 'BYE') {
    log('info', uuid, 'received BYE');
    const rs = 200, rr = 'OK';
    const res = sip.makeResponse(req, rs, rr);
    state.sip_stack.send(res);
    log('info', uuid, `replied with ${rs} ${rr}`);

    const call = registrar[uuid];
    if (!call) {
      log('warn', uuid, 'BYE for non-existent call');
      return;
    }
    free_call(state, call, uuid);
    return;
  }

  if (req.method === 'INVITE') {
    log('info', uuid, 'received re-INVITE');
    const call = registrar[uuid];
    if (!call) {
      const rs = 481, rr = 'Call/Transaction Does Not Exist';
      state.sip_stack.send(sip.makeResponse(req, rs, rr));
      log('error', uuid, 're-INVITE for non-existent call');
      return;
    }

    let rs = 200, rr = 'OK';
    let res = sip.makeResponse(req, rs, rr);
    res.headers['content-type'] = 'application/sdp';
    res.content = call.answer_sdp;

    if (!res.content) {
      log('error', uuid, 'No stored answer SDP for re-INVITE');
      rs = 500; rr = 'Internal Server Error';
      res = sip.makeResponse(req, rs, rr);
    }

    state.sip_stack.send(res);
    log('info', uuid, `re-INVITE ${rs === 200 ? 'accepted' : 'rejected'} with ${rs} ${rr}`);
    return;
  }

  log('error', uuid, `Unsupported in-dialog method: ${req.method}`);
};

// ---- SIP stack factory ---------------------------------------------------
const create_sip_stack = (state, actor_id) => {
  const sip_stack = sip.create(
    { address: config.local_ip, port: config.sip_port, publicAddress: config.public_ip },
    (req) => {
      try {
        const uuid = req.headers['call-id'];
        log('info', uuid, `got SIP request ${req.method} from ${req.headers.from.uri}`, {
          method: req.method, fromUri: req.headers.from.uri, hasContact: !!req.headers.contact
        });

        const to_tag = req.headers['to'].params.tag;

        // out-of-dialog (no To tag)
        if (!to_tag && req.method !== 'INVITE') {
          let rs = 200, rr = 'OK';
          let res = sip.makeResponse(req, rs, rr);

          if (req.method === 'OPTIONS') {
            log('info', uuid, 'Processing OPTIONS request for capabilities');
            res.headers['content-type'] = 'application/sdp';
            res.headers['allow']  = 'INVITE, ACK, BYE, CANCEL, OPTIONS, INFO';
            res.headers['accept'] = 'application/sdp, application/mrcp';
            res.content = gen_capabilities_sdp(config.public_ip, config.mrcp_port);
            log('debug', uuid, 'OPTIONS response generated', { sdpLength: res.content.length });
          }

          state.sip_stack.send(res);

          if (req.method === 'CANCEL') {
            log('info', uuid, 'Processing CANCEL request');
            const call = registrar[uuid];
            if (!call) {
              log('warn', uuid, 'CANCEL for non-existent call');
              return;
            }
            rs = 487; rr = 'Request Terminated';
            res = sip.makeResponse(call.sip_req, rs, rr);
            log('info', uuid, 'sending 487 due to CANCEL');
            state.sip_stack.send(res);
            free_call(state, call, uuid);
            return;
          } else if (req.method !== 'OPTIONS') {
            log('info', uuid, `unexpected out-of-dialog ${req.method}. Sent default ${rs} ${rr} reply`);
          } else {
            log('info', uuid, `OPTIONS request processed with ${rs} ${rr}`);
          }
          return;
        }

        // in-dialog
        if (to_tag) {
          process_in_dialog_request(uuid, state, req);
          return;
        }

        // brand new INVITE
        process_incoming_call(uuid, state, req, actor_id);
      } catch (err) {
        log('error', 'sip_server', `Exception processing SIP request: ${err.message}`, {
          stack: err.stack, method: req?.method, callId: req?.headers?.['call-id']
        });
        try {
          const rs = 500, rr = 'Internal Server Error';
          const res = sip.makeResponse(req, rs, rr);
          state.sip_stack.send(res);
        } catch (e) {
          log('error', 'sip_server', `Failed to send error response: ${e.message}`, { stack: e.stack });
        }
      }
    }
  );
  return sip_stack;
};

// ---- teardown ------------------------------------------------------------
const free_call = (state, call, uuid) => {
  stats.activeCalls = Math.max(0, stats.activeCalls - 1);
  telemetry.onCallEnd(uuid, 'ended');

  log('info', uuid, 'Freeing call resources', {
    activeCalls: stats.activeCalls,
    trace_id: call?.trace_id,
    hasSdpSession: !!call.sdp_session,
    hasRtpSession: !!call.rtp_session
  });

  dispatch(state.mrcp_server, { type: MT.SESSION_TERMINATED, data: { uuid }, handler: call.handler });

  if (call.sdp_session) {
    mrcp_utils.sdp_session_manager.removeSession(uuid);
    log('info', uuid, `Removed SDP session: ${call.sdp_session.session_id}`);
  }

  if (call.rtp_session) {
    try {
      // DO NOT removeAllListeners() on the socket; it would break the pooled session
      state.free_rtp_sessions.push(call.rtp_session.id);
      log('info', uuid, `deallocated rtp_session ${call.rtp_session.id}`, {
        freeSessionsCount: state.free_rtp_sessions.length
      });
    } catch (e) {
      log('error', uuid, `Failed to return RTP session to pool: ${e.message}`, { stack: e.stack });
    }
  }

  delete registrar[uuid];
  log('info', uuid, `removed from registrar. Remaining active calls: ${Object.keys(registrar).length}`);
};

// ---- actor ---------------------------------------------------------------
module.exports = (parent) => spawn(
  parent,
  (state = {}, msg, ctx) => {
    log('debug', 'sip_server', `got ${msg.type}`);

    if (msg.type === MT.START) {
      log('info', 'sip_server', 'Starting SIP server');
      state.mrcp_server = msg.data.mrcp_server;

      const udp_ports = _.range(config.rtp_lo_port, config.rtp_hi_port, 2);
      log('info', 'sip_server', `Allocating RTP port range: ${config.rtp_lo_port}-${config.rtp_hi_port} (${udp_ports.length} sessions)`);

      state.free_rtp_sessions = new Deque();
      for (let i = 0; i < udp_ports.length; i++) state.free_rtp_sessions.push(i);

      rtp_utils.alloc_rtp_sessions(udp_ports, config.local_ip)
        .then((rtp_sessions) => {
          stats.rtpSessions = rtp_sessions.length;
          telemetry.setRtpSessionTotal(rtp_sessions.length);
          log('info', 'sip_server', `Successfully allocated ${rtp_sessions.length} RTP sessions`);
          dispatch(ctx.self, { type: MT.PROCEED, data: { rtp_sessions } });
        })
        .catch((err) => {
          log('error', 'sip_server', `CRITICAL: could not allocate RTP range: ${err.message}`, { stack: err.stack });
          process.exit(1);
        });
      return state;

    } else if (msg.type === MT.PROCEED) {
      state.rtp_sessions = msg.data.rtp_sessions;

      try {
        state.sip_stack = create_sip_stack(state, ctx.self);
        log('info', 'sip_server', `SIP server listening on ${config.local_ip}:${config.sip_port}`);
      } catch (err) {
        log('error', 'sip_server', `Failed to create SIP stack: ${err.message}`, { stack: err.stack });
        process.exit(1);
      }

      // ------- Robust RTP inactivity watchdog --------------------------------
      const timeoutMs       = (config.rtp_timeout ?? 30000);           // inactivity window
      const initialGraceMs  = (config.rtp_initial_grace_ms ?? Math.max(10000, Math.min(30000, timeoutMs)));
      const logEveryMs      = 60000;

      state.rtpCheckTimer = setInterval(() => {
        const now = Date.now();
        const inactive = [];

        Object.keys(registrar).forEach((uuid) => {
          const call = registrar[uuid];
          if (!call?.rtp_session) return;

          const activityTs     = call.rtp_session.activity_ts || 0;
          const lastPacketAgo  = activityTs ? (now - activityTs) : Infinity;
          const sessionAgeMs   = now - (call.created_at || now);
          const mediaStarted   = !!call.media_started;

          // Guard: before first RTP, allow initial grace
          if (!mediaStarted && sessionAgeMs < initialGraceMs) return;

          // Enforce inactivity
          if (lastPacketAgo > timeoutMs) {
            inactive.push({ uuid, lastPacketAgo, sessionAgeMs });
          }
        });

        inactive.forEach(({ uuid, lastPacketAgo, sessionAgeMs }) => {
          const call = registrar[uuid];
          if (!call) return;

          const inactiveSeconds = Math.round(lastPacketAgo / 1000);
          log('warn', uuid, `Terminating call due to RTP inactivity (${inactiveSeconds}s)`, {
            inactiveSeconds,
            rtpTimeout: timeoutMs,
            sessionAgeMs
          });

          free_call(state, call, uuid);

          if (call.sip_res) {
            state.sip_stack.send({
              method: 'BYE',
              uri: call.sip_req.headers.contact
                ? call.sip_req.headers.contact[0].uri
                : call.sip_req.headers.from.uri,
              headers: {
                to: call.sip_res.headers.from,
                from: call.sip_res.headers.to,
                'call-id': call.sip_req.headers['call-id'],
                cseq: { method: 'BYE', seq: call.sip_req.headers.cseq.seq + 1 },
                via: []
              }
            }, (res) => {
              log('info', uuid, `BYE for inactive call got: ${res.status} ${res.reason}`);
            });
          } else {
            const rs = 408, rr = 'Request Timeout (RTP Inactive)';
            state.sip_stack.send(sip.makeResponse(call.sip_req, rs, rr));
            log('info', uuid, `refused with ${rs} ${rr}`);
          }
        });

        // periodic service stats
        if ((now % logEveryMs) < 1000) {
          log('info', 'sip_server',
              `Stats: ${Object.keys(registrar).length} active calls, ${state.free_rtp_sessions.length} free RTP sessions`);
        }
      }, 1000);

      log('info', 'sip_server', 'SIP server fully initialized and ready');
      return state;

    } else if (msg.type === MT.SESSION_CREATED_ACK) {
      const uuid = msg.data.uuid;

      if (!registrar.hasOwnProperty(uuid)) {
        log('warn', uuid, 'SESSION_CREATED_ACK for call not in registrar anymore');
        return state;
      }

      const data = registrar[uuid];
      const rtp_session = data.rtp_session;
      const codec = data.selected_codec;

      const payload = {
        id: parseInt(data.selected_payload, 10),
        codec_name: codec.name,
        clock_rate: codec.clock_rate
      };

      log('info', uuid, `Generating answer SDP with codec ${codec.description} (payload ${payload.id})`);

      const answer_sdp = mrcp_utils.gen_answer_sdp(
        config.public_ip,
        config.mrcp_port,
        rtp_session.local_port,
        data.connection,
        `${data.uuid}@${data.resource}`,
        data.resource,
        payload,
        data.sdp_session
      );

      data.answer_sdp = answer_sdp;

      let rs = 200, rr = 'OK';
      let res = sip.makeResponse(data.sip_req, rs, rr);
      res.headers.to.params.tag = rstring();

      const transport = get_transport(data.sip_req.uri);
      res.headers['record-route'] = data.sip_req.headers['record-route'];
      res.headers.contact = [{ uri: `sip:mrcp_server@${config.public_ip}:${config.sip_port}`, params: { transport } }];
      res.headers['content-type'] = 'application/sdp';
      res.headers['allow']  = 'INVITE, ACK, BYE, CANCEL, OPTIONS, INFO';
      res.headers['accept'] = 'application/sdp, application/mrcp';
      res.content = answer_sdp;

      data.sip_res = res;

      log('debug', uuid, 'Answer SDP generated', { sdpLength: answer_sdp.length, codec: codec.description });

      state.sip_stack.send(res, (ack_res) => {
        if (ack_res) {
          log('debug', uuid, `Got response to 200 OK: ${ack_res.status} ${ack_res.reason}`);
        }
      });

      log('info', uuid, `INVITE for ${data.resource} accepted with ${rs} ${rr} using ${codec.description}`);
      return state;

    } else if (msg.type === MT.ADMIN_TERMINATE) {
      const uuid = msg.data?.uuid;
      if (!uuid) return state;
      const call = registrar[uuid];
      if (!call) {
        log('warn', uuid, 'ADMIN_TERMINATE for non-existent call');
        return state;
      }

      log('warn', uuid, 'ADMIN_TERMINATE requested', { reason: msg.data?.reason });
      free_call(state, call, uuid);
      return state;

    } else {
      log('warn', 'sip_server', `got unexpected message type: ${msg.type}`, {
        messageData: msg.data ? Object.keys(msg.data) : null
      });
      return state;
    }
  },
  'sip_server'
);
