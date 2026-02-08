/*  src/actors/mrcp_server.js  ─────────────────────────────────────────────
 *  MRCP server actor – accepts TCP connections, parses MRCP messages,
 *  and routes them to either a speech-synth or speech-recog child actor.
 *  ---------------------------------------------------------------------- */
require('magic-globals');

const { spawn, dispatch } = require('nact');
const mrcp     = require('mrcp');
const { logger, log: winLog } = require('../logger.js');
const u        = require('../utils.js');
const MT       = require('../message_types.js');
const config   = require('config');
const speechrecoger = require('./speechrecoger.js');
const telemetry = require('../telemetry.js');

const registrar     = require('../registrar.js');

// Simple line counter for logging
let logLineCounter = 0;
const getLogLine = () => ++logLineCounter;

const FILE = u.filename();
const log = (level, entity, msg, extra = {}) =>
  winLog(getLogLine(), level, entity, `(${FILE}:${getLogLine()}) ${msg}`, extra);

// Connection tracking for logging
const connectionMap = new Map();

/* ──────────────────────────────────────────────────────────────
 *  Helper function to safely get peer information from MrcpSocket
 * ──────────────────────────────────────────────────────────── */
function getPeerInfo(conn) {
  try {
    // For MrcpSocket, the actual TCP socket is in conn._socket
    const socket = conn._socket;
    if (socket) {
      const address = socket.remoteAddress || 'unknown';
      const port = socket.remotePort || '?';
      return `${address}:${port}`;
    }
    
    // Fallback to direct properties (shouldn't happen with MrcpSocket)
    const address = conn.remoteAddress || 'unknown';
    const port = conn.remotePort || '?';
    return `${address}:${port}`;
  } catch (error) {
    return 'unknown:?';
  }
}

/* ──────────────────────────────────────────────────────────────
 *  exported actor factory
 * ──────────────────────────────────────────────────────────── */
module.exports = parent =>
  spawn(
    parent,
    (state = { server: null }, msg, ctx) => {
      /* pretty print every inbound framework message */
      log('info', 'mrcp_server', `got ${msg.type}`);

      /* ─────────────── 1. bootstrap ─────────────── */
      if (msg.type === MT.START) {
        /* create a plain-TCP server (mrcp.createServer gives us a parser) */
        state.server = mrcp.createServer(conn => {
          const peer = getPeerInfo(conn);
          const connectionId = `conn_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;

          // Store connection info for tracking
          connectionMap.set(connectionId, {
            peer: peer,
            startTime: Date.now(),
            conn: conn
          });

          telemetry.onConnectionOpen({
            id: connectionId,
            peer,
            remoteAddress: conn._socket?.remoteAddress,
            remotePort: conn._socket?.remotePort
          });
          
          log('info', 'mrcp_server', `new MRCP connection from ${peer}`, {
            totalConnections: telemetry.getStats().totalConnections,
            activeConnections: telemetry.getStats().activeConnections,
            connectionId: connectionId,
            socketInfo: {
              hasSocket: !!conn._socket,
              socketRemoteAddress: conn._socket?.remoteAddress,
              socketRemotePort: conn._socket?.remotePort
            }
          });

          /* per-packet handler (mrcp lib already parsed headers/body) */
          conn.on('data', data => {
            try {
              const channelId = data.headers['channel-identifier'];
              const uuid = channelId?.split('@')[0];
              
              if (!uuid) {
                log('warn', 'mrcp_server',
                    'packet missing channel-identifier → ignoring', {
                    headers: Object.keys(data.headers || {}),
                    peer: peer,
                    hasChannelId: !!channelId,
                    requestMethod: data.method,
                    requestId: data.request_id
                });
                return;
              }
              
              data.uuid = uuid;

              /* unknown session? → send "405 METHOD NOT ALLOWED" */
              if (!registrar[uuid]) {
                log('warn', uuid,
                    'MRCP for unknown uuid – responding 405', {
                    channelId: channelId,
                    peer: peer,
                    registrarKeys: Object.keys(registrar).length,
                    method: data.method
                });
                
                try {
                  const resp = mrcp.builder.build_response(
                    data.request_id, 405, 'COMPLETE',
                    {
                      'Channel-Identifier': channelId,
                      'Content-Length'    : '0'
                    }
                  ) + '\r\n';
                  u.safe_write(conn, Buffer.from(resp, 'ascii'));
                } catch (respError) {
                  log('error', uuid, `Error sending 405 response: ${respError.message}`, {
                    stack: respError.stack,
                    peer: peer
                  });
                }
                return;
              }

              /* route to the per-call handler actor */
              const handler = registrar[uuid].handler;
              if (!handler) {
                log('error', uuid,
                    'no handler yet – SESSION_CREATED must be missing', {
                    registrarEntry: !!registrar[uuid],
                    peer: peer,
                    method: data.method
                });
                return;
              }
              
              dispatch(handler, { type: MT.MRCP_MESSAGE, data, conn });
              
            } catch (e) {
              telemetry.onError('mrcp_server', e);
              log('error', 'mrcp_server', `parser loop error: ${e.message}`, {
                stack: e.stack,
                peer: peer,
                errorCount: telemetry.getStats().errors,
                dataType: typeof data,
                hasHeaders: !!(data && data.headers)
              });
            }
          });

          conn.on('error', err => {
            telemetry.onError('mrcp_connection', err);
            log('error', 'mrcp_server', `connection error: ${err.message}`, {
              stack: err.stack,
              peer: peer,
              code: err.code,
              errorCount: telemetry.getStats().errors,
              connectionId: connectionId
            });
          });

          conn.on('close', () => {
            const info = connectionMap.get(connectionId);
            const duration = info ? (Date.now() - info.startTime) : undefined;
            connectionMap.delete(connectionId);
            telemetry.onConnectionClose(connectionId, 'close');
            
            log('info', 'mrcp_server', `connection closed from ${peer}`, {
              activeConnections: telemetry.getStats().activeConnections,
              connectionId: connectionId,
              duration: duration
            });
          });

          conn.on('end', () => {
            log('debug', 'mrcp_server', `connection ended from ${peer}`, {
              connectionId: connectionId
            });
          });

          // Handle underlying socket events for better monitoring
          if (conn._socket) {
            conn._socket.on('timeout', () => {
              log('warn', 'mrcp_server', `socket timeout from ${peer}`, {
                connectionId: connectionId
              });
            });
          }
        });

        // Add error handling for the server itself
        state.server.on('error', (err) => {
          telemetry.onError('mrcp_server', err);
          log('error', 'mrcp_server', `server error: ${err.message}`, {
            stack: err.stack,
            code: err.code,
            errorCount: telemetry.getStats().errors
          });
        });

        state.server.listen(config.get('mrcp_port'), config.get('local_ip'),
          () => {
            const address = `${config.get('local_ip')}:${config.get('mrcp_port')}`;
            log('info', 'mrcp_server', `listening ${address}`, {
              address: address,
              startTime: new Date().toISOString(),
              serverType: 'MRCP'
            });
          });

        return state;
      }

      /* ─────────────── 2. a SIP side actor just said "session created" ─────────────── */
      if (msg.type === MT.SESSION_CREATED) {
        const { uuid, resource } = msg.data;

        if (!registrar[uuid]) {
          log('warn', uuid,
              'SESSION_CREATED for uuid no longer in registrar – ignoring', {
              registrarKeys: Object.keys(registrar).length,
              resource: resource
          });
          return state;
        }
        
        if (registrar[uuid].handler) {
          log('error', uuid, 'handler already exists – fatal', {
            existingHandler: !!registrar[uuid].handler,
            resource: resource
          });
          process.exit(1);
        }

        /* spin up the appropriate child */
        let handler;
        try {
          if (resource === 'speechsynth') {
            // handler = speechsynther(ctx.self, uuid); // Uncomment when you have speechsynther
            log('warn', uuid, 'speechsynther not implemented yet', {
              resource: resource
            });
            telemetry.onSessionTerminated(uuid, 'not_implemented');
            return state;
          } else {
            handler = speechrecoger(ctx.self, uuid);
          }

          registrar[uuid].handler = handler;
          
          // Track live session with enhanced info
          const sessionInfo = {
            uuid: uuid,
            resource: resource,
            startTime: Date.now(),
            peer: registrar[uuid].peer || 'unknown',
            status: 'active',
            remoteIp: registrar[uuid].remote_ip || 'unknown',
            codec: registrar[uuid].selected_codec?.description || registrar[uuid].selected_codec?.name || 'unknown',
            traceId: registrar[uuid].trace_id
          };
          telemetry.onSessionCreated({
            uuid: sessionInfo.uuid,
            traceId: sessionInfo.traceId,
            resource: sessionInfo.resource,
            peer: sessionInfo.peer,
            remoteIp: sessionInfo.remoteIp,
            codec: sessionInfo.codec,
            startTime: sessionInfo.startTime
          });

          log('info', uuid, `handler started for ${resource}`, {
            resource: resource,
            totalSessions: telemetry.getStats().totalSessions,
            activeSessions: telemetry.getStats().activeSessions,
            peer: sessionInfo.peer,
            codec: sessionInfo.codec,
            trace_id: sessionInfo.traceId
          });

          /* tell child it can start */
          dispatch(handler, { type: MT.START, data: msg.data });

          /* ACK back to sip_server */
          dispatch(msg.sender, { type: MT.SESSION_CREATED_ACK, data: { uuid } });
          
        } catch (error) {
          telemetry.onError('mrcp_session_create', error);
          telemetry.onSessionTerminated(uuid, 'create_error');
          log('error', uuid, `error creating handler: ${error.message}`, {
            stack: error.stack,
            resource: resource,
            errorCount: telemetry.getStats().errors
          });
        }

        return state;
      }

      /* ─────────────── 3. end of call from SIP side ─────────────── */
      if (msg.type === MT.SESSION_TERMINATED) {
        const uuid = msg.data?.uuid;
        
        if (uuid) {
          telemetry.onSessionTerminated(uuid, 'sip_end');

          const s = telemetry.getSessions().find(x => x.uuid === uuid);
          log('info', uuid, `session terminated`, {
            duration: s?.durationMs,
            activeSessions: telemetry.getStats().activeSessions,
            peer: s?.peer,
            resource: s?.resource,
            trace_id: s?.traceId
          });
        }
        
        if (msg.handler) {
          dispatch(msg.handler, { type: MT.TERMINATE });
        }
        
        return state;
      }

      /* ─────────────── 4. fallthrough unexpected ─────────────── */
      log('error', 'mrcp_server',
          `unexpected message type: ${msg.type}`, {
          messageData: msg.data ? Object.keys(msg.data) : null,
          hasSender: !!msg.sender,
          messageKeys: Object.keys(msg)
      });
      return state;
    },
    'mrcp_server'
  );
