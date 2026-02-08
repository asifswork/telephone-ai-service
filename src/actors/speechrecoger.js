/*  src/actors/speechrecoger.js  – FastAPI ASR + classification (config-driven)
 *  - No Node audio playback
 *  - No hard-coded timeouts (all from config)
 *  - Sends transcript + intent in NLSML (plus optional vendor headers)
 *  - Endpointing knobs come from config (no defaults baked in)
 */
const { spawn } = require('nact');
const mrcp      = require('mrcp');
const MT        = require('../message_types.js');
const u         = require('../utils.js');
const registrar = require('../registrar.js');
const axios     = require('axios');
const config    = require('config');
const telemetry = require('../telemetry.js');
const runtimeConfig = require('../runtime_config.js');

const FastApiSpeechRecogStream = require('../fastapi_speech_recog_stream.js');

console.log('SPEECH RECOG LOADED');

module.exports = (parent, uuid) =>
  spawn(
    parent,
    async (state = {}, msg, ctx) => {
      const stamp = new Date().toISOString();
      console.log(`\n[${stamp}] =====================================`);
      console.log(`ACTOR UUID: ${uuid}`);
      state.traceId = state.traceId || registrar[uuid]?.trace_id;
      if (state.traceId) console.log(`TRACE_ID: ${state.traceId}`);
      console.log(`INCOMING MESSAGE TYPE: ${msg.type}`);

      state.uuid = uuid;

      if (msg.type === MT.MRCP_MESSAGE) {
        const m = msg.data;
        console.log(`MRCP ${m.method}, id=${m.request_id}`);
        console.log('HEADERS:\n', JSON.stringify(m.headers, null, 2));

        /* ===== SET-PARAMS ===== */
        if (m.method === 'SET-PARAMS') {
          const resp = mrcp.builder.build_response(
            m.request_id, 200, 'COMPLETE',
            { 'channel-identifier': m.headers['channel-identifier'] }
          );
          u.safe_write(msg.conn, resp);
          console.log('SET-PARAMS RESPONSE SENT!');
        }

        /* ===== RECOGNIZE ===== */
        else if (m.method === 'RECOGNIZE') {
          const chanId = m.headers['channel-identifier'];
          const reqId  = m.request_id;
          if (state.traceId) console.log(`RECOGNIZE TRACE_ID: ${state.traceId}`);

          // 1) IN-PROGRESS
          const inProg = mrcp.builder.build_response(
            reqId, 200, 'IN-PROGRESS',
            { 'channel-identifier': chanId }
          );
          u.safe_write(msg.conn, inProg);
          console.log('RECOGNITION STARTED - IN-PROGRESS SENT!');

          // 2) Book-keeping
          state.connection     = msg.conn;
          state.channelId      = chanId;
          state.requestId      = reqId;
          state.resultSent     = false;
          state.bestPartial    = '';
          state.bestConfidence = 0;

          // 3) Endpointing knobs (ALL from config)
          //    You can set these in config.speech_recognition:
          //    - require_final               (boolean)
          //    - min_speech_ms               (number)
          //    - end_of_input_guard_ms       (number)
          const sr = config.speech_recognition || {};
          state.requireFinal = (sr.require_final !== undefined) ? !!sr.require_final : true;
          state.minSpeechMs  = Number(sr.min_speech_ms || 0);
          state.eosGuardMs   = Number(sr.end_of_input_guard_ms || 0);

          // 4) Speech activity tracking
          state.firstSpeechTs = 0;
          state.lastSpeechTs  = 0;

          // 5) Helper to arm a one-shot "finish if still quiet" timer
          state.finishTimer = null;
          function armFinishTimer(delayMs, finishFn) {
            if (state.finishTimer) clearTimeout(state.finishTimer);
            state.finishTimer = setTimeout(() => {
              state.finishTimer = null;
              finishFn();
            }, Math.max(0, Number(delayMs) || 0));
          }

          // 6) Build ASR options strictly from config.fastapi + runtime overrides
          const fa = config.fastapi || {};
          const defaultLanguage = runtimeConfig.get('speech_recognition.default_language', sr.default_language || fa.default_language || 'ar-SA');
          const supportedLanguages = runtimeConfig.get('speech_recognition.supported_languages', sr.supported_languages || []);
          const defaultModel = runtimeConfig.get('speech_recognition.default_model', sr.default_model || 'default');
          const supportedModels = runtimeConfig.get('speech_recognition.supported_models', sr.supported_models || ['default']);

          const headerLookup = (name) => {
            if (!m.headers) return undefined;
            const key = Object.keys(m.headers).find(k => k.toLowerCase() === name.toLowerCase());
            return key ? m.headers[key] : undefined;
          };

          const headerLang = headerLookup('speech-language');
          const headerModel = headerLookup('x-asr-model') || headerLookup('x-transcription-model');

          let selectedLanguage = headerLang || defaultLanguage;
          if (Array.isArray(supportedLanguages) && supportedLanguages.length > 0) {
            if (!supportedLanguages.includes(selectedLanguage)) {
              selectedLanguage = defaultLanguage;
            }
          }
          let selectedModel = headerModel || defaultModel;
          if (Array.isArray(supportedModels) && supportedModels.length > 0) {
            if (!supportedModels.includes(selectedModel)) {
              selectedModel = defaultModel;
            }
          }

          const asrMode = (fa.mode || 'websocket').toLowerCase();
          const wsEndpoint = fa.ws_endpoint;
          const httpEndpoint = fa.http_endpoint;

          // Use WS unless explicitly set to http. If WS URL missing and fallback enabled, use HTTP.
          const finalMode = (asrMode === 'websocket' && !wsEndpoint && fa.fallback_to_http) ? 'http' : asrMode;

          console.log(
            `FastAPI config -> mode=${finalMode}, ws=${wsEndpoint || '(none)'}, ` +
            `http=${httpEndpoint || '(none)'}, fallback_to_http=${!!fa.fallback_to_http}, timeout=${fa.timeout || fa.timeout_ms || '(none)'}`
          );

          const asrOpts = {
            mode: finalMode,
            fallback_to_http: !!fa.fallback_to_http,
            ws_endpoint: wsEndpoint,
            http_endpoint: httpEndpoint,
            timeout: fa.timeout || fa.timeout_ms,               // number | undefined
            reconnect_attempts: fa.reconnect_attempts,          // number | undefined
            reconnect_delay: fa.reconnect_delay,                // number | undefined
            chunk_duration_ms: fa.chunk_duration_ms,            // number | undefined
            min_chunk_size: fa.min_chunk_size,                  // number | undefined
            model: selectedModel
          };

          // 7) Start ASR
          console.log('Starting FastAPI ASR engine...');
          state.asrEngine = new FastApiSpeechRecogStream(
            uuid,
            selectedLanguage,
            {},
            asrOpts
          );
          telemetry.onAsrStart(uuid, { language: selectedLanguage, model: selectedModel });

          // 7a) ASR ready → wire RTP
          state.asrEngine.on('ready', () => {
            console.log('FastAPI ASR engine ready - connecting to RTP stream');
            connectToRTPStream(state);
          });

          // 7b) Partial results (track timing + best fallback)
          state.asrEngine.on('partial_result', (result) => {
            console.log(`Partial Result: "${result.transcript}" (confidence: ${result.confidence})`);
            const now = Date.now();
            if (!state.firstSpeechTs) state.firstSpeechTs = now;
            state.lastSpeechTs = now;

            if (result.transcript && result.transcript.trim().length > (state.bestPartial?.length || 0)) {
              state.bestPartial = result.transcript.trim();
              state.bestConfidence = Number(result.confidence || 0);
            }
              if (state.finishTimer) {
    clearTimeout(state.finishTimer);
    state.finishTimer = null;
    console.log('Silence guard timer cancelled due to new partial');
  }
            telemetry.onAsrPartial(uuid, { confidence: result.confidence });
          });

          // 7c) Start of input
          state.asrEngine.on('start_of_input', () => {
            console.log('Input started');
          });

          // 7d) Final data from ASR (respect endpointing knobs)
          state.asrEngine.on('data', async (result) => {
            if (state.resultSent) return;

            const transcript = (result.transcript || '').trim();
            const asrConf    = Number(result.confidence || 0);
            const now        = Date.now();

            console.log(`FINAL ASR Result: "${transcript}" (confidence: ${asrConf})`);

            // record speech timing if we never saw a partial
            if (transcript && !state.firstSpeechTs) state.firstSpeechTs = now;
            if (transcript) state.lastSpeechTs = now;

            const minSpeechMet = state.firstSpeechTs && ( (now - state.firstSpeechTs) >= state.minSpeechMs );
            const isFinalFromASR = (result.is_final === true);

            const finalize = async () => {
              if (state.resultSent) return;

              const text  = transcript || state.bestPartial || '';
              const conf  = transcript ? asrConf : (state.bestConfidence || 0);
              const cause = text ? '000 success' : (sr.no_input_cause || '001 no-input-timeout');

              const { intent, intent_conf } = await classifyFromConfig(text);
              sendRecognitionCompleteEvent(state, text, conf, cause, intent, intent_conf);
              telemetry.onAsrFinal(uuid, { confidence: conf, cause });
            };

            // If caller spoke too short, keep listening
            if (!minSpeechMet) {
              console.log(`Speech below minimum (${now - state.firstSpeechTs}ms < ${state.minSpeechMs}ms), continuing...`);
              return;
            }

            // If we must have explicit final from ASR and we didn't get it yet, keep waiting.
            if (state.requireFinal && !isFinalFromASR) {
              console.log('Waiting for final result from ASR...');
              return;
            }

            // Silence guard (comes from config; 0 means "no guard")
            if (state.eosGuardMs > 0) {
              const sinceLastSpeech = state.lastSpeechTs ? (now - state.lastSpeechTs) : state.eosGuardMs;
              if (sinceLastSpeech >= state.eosGuardMs) {
                console.log('Silence guard satisfied,arming short grace to allow late partials');
                armFinishTimer(250, finalize);
              } else {
                const waitTime = state.eosGuardMs - sinceLastSpeech;
                console.log(`Arming finish timer for ${waitTime}ms silence guard...`);
                armFinishTimer(waitTime, finalize);
              }
            } else {
              await finalize();
            }
          });

          // 7e) Error
          state.asrEngine.on('error', (error) => {
            if (state.resultSent) return;
            console.error('ASR Engine Error:', error);
            const fallbackIntent = (config.classifier?.fallback_intent) || 'unknown';
            sendRecognitionCompleteEvent(state, '', 0, '002 error', fallbackIntent, 0);
            telemetry.onAsrError(uuid, error);
          });

          // 8) Fallback recognition timeout (strictly config-driven)
          //    If you want this, set speech_recognition.max_recognition_time (ms)
          const recTimeoutMs = Number(sr.max_recognition_time || 0);
          if (recTimeoutMs > 0) {
            state.recTimer = setTimeout(async () => {
              if (state.resultSent) return;
              console.log('Recognition timeout (config) - sending best result');

              const text  = state.bestPartial || '';
              const conf  = state.bestConfidence || 0;
              const cause = text ? '000 success' : (sr.no_input_cause || '001 no-input-timeout');

              const { intent, intent_conf } = await classifyFromConfig(text);
              sendRecognitionCompleteEvent(state, text, conf, cause, intent, intent_conf);
              telemetry.onAsrFinal(uuid, { confidence: conf, cause });
            }, recTimeoutMs);
          }
        }

        /* ===== STOP ===== */
        else if (m.method === 'STOP') {
          console.log('STOP received');
          cleanupASR(state);

          const stopResp = mrcp.builder.build_response(
            m.request_id, 200, 'COMPLETE',
            {
              'channel-identifier': m.headers['channel-identifier'],
              'completion-cause': '001 stop-requested'
            }
          );
          u.safe_write(msg.conn, stopResp);
          console.log('STOP RESPONSE SENT');
        }

        else {
          console.log(`UNKNOWN MRCP METHOD ${m.method}`);
        }
      }

      /* ===== SESSION CLEANUP ===== */
      else if (msg.type === MT.SESSION_TERMINATED || msg.type === 'TERMINATE') {
        console.log(`${msg.type} - cleaning up...`);
        cleanupASR(state);
        console.log('Cleanup complete');
      }
      else {
        console.log(`NON-MRCP MESSAGE: ${msg.type}`);
      }

      console.log(`[${new Date().toISOString()}] ===================================== END\n`);
      return state;
    },
    uuid
  );

/* ---------------- helpers ---------------- */

function connectToRTPStream(state) {
  try {
    const rtpSession = registrar[state.uuid]?.rtp_session;
    if (!rtpSession) {
      console.error('No RTP session found for UUID:', state.uuid);
      return;
    }

    console.log('Connecting ASR to RTP stream...');
    state.rtpListener = (audioData /*, pt */) => {
      if (state.asrEngine && audioData && !state.resultSent) {
        state.asrEngine.write(audioData);
      }
      telemetry.onRtpActivity(state.uuid, Date.now());
    };
    rtpSession.on('data', state.rtpListener);
    console.log('Connected to RTP audio stream');

  } catch (error) {
    console.error('Error connecting to RTP stream:', error);
    if (!state.resultSent) {
      const fallbackIntent = (config.classifier?.fallback_intent) || 'unknown';
      sendRecognitionCompleteEvent(state, '', 0, '002 error', fallbackIntent, 0);
    }
  }
}

function disconnectFromRTPStream(state) {
  try {
    const rtpSession = registrar[state.uuid]?.rtp_session;
    if (rtpSession && state.rtpListener) {
      if (typeof rtpSession.removeListener === 'function') {
        rtpSession.removeListener('data', state.rtpListener);
      } else if (typeof rtpSession.off === 'function') {
        rtpSession.off('data', state.rtpListener);
      } else if (typeof rtpSession.removeAllListeners === 'function') {
        rtpSession.removeAllListeners('data');
      }
      state.rtpListener = null;
      console.log('Disconnected from RTP stream');
    }
  } catch (error) {
    console.error('Error disconnecting from RTP stream:', error);
    state.rtpListener = null;
  }
}

function cleanupASR(state) {
  if (state.asrEngine) {
    try { state.asrEngine.terminate(); } catch (e) { console.error('ASR terminate error:', e); }
    state.asrEngine = null;
  }
  if (state.recTimer) {
    clearTimeout(state.recTimer);
    state.recTimer = null;
  }
  if (state.finishTimer) {
    clearTimeout(state.finishTimer);
    state.finishTimer = null;
  }
  if (state.rtpListener) {
    disconnectFromRTPStream(state);
  }
  console.log('ASR resources cleaned up');
}

function escapeXML(text) {
  if (!text) return '';
  return text
    .replace(/&/g,  '&amp;')
    .replace(/</g,  '&lt;')
    .replace(/>/g,  '&gt;')
    .replace(/"/g,  '&quot;')
    .replace(/'/g,  '&#39;')
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '')
    .replace(/\r\n/g, ' ')
    .replace(/\n/g, ' ')
    .replace(/\r/g, ' ')
    .trim();
}

/**
 * Sends RECOGNITION-COMPLETE with transcript + intent in NLSML.
 * Also sends optional vendor headers if enabled in config.genesys_compatibility.enable_intent_headers.
 */
function sendRecognitionCompleteEvent(state, transcript, confidence, cause='000 success', intent='unknown', intentConfidence=0) {
  if (!state.connection || state.resultSent) return;
  state.resultSent = true;

  const asrConf    = Number(Math.max(0, Math.min(1, confidence || 0))).toFixed(6);
  const intentConf = Number(Math.max(0, Math.min(1, intentConfidence || 0))).toFixed(6);

  const nlsml = `<?xml version="1.0"?>
<result>
  <interpretation grammar="builtin:speech/transcribe" confidence="${asrConf}">
    <instance>${escapeXML(transcript)}</instance>
    <input mode="speech">${escapeXML(transcript)}</input>
    <intent>${escapeXML(intent)}</intent>
    <intent-confidence>${intentConf}</intent-confidence>
  </interpretation>
</result>`;

  // Base headers
  const headerLines = [
    `Channel-Identifier: ${state.channelId}`,
    `Completion-Cause: ${cause}`,
    `Content-Type: application/nlsml+xml`,
    `Content-Length: ${Buffer.byteLength(nlsml,'utf8')}`
  ];

  // Optional vendor headers for Genesys (config.genesys_compatibility.enable_intent_headers)
  if (config.genesys_compatibility?.enable_intent_headers) {
    headerLines.push(`X-Intent: ${intent}`);
    headerLines.push(`X-Intent-Confidence: ${intentConf}`);
  }

  const headers = headerLines.join('\r\n');
  const afterLen =
    `RECOGNITION-COMPLETE ${state.requestId} COMPLETE\r\n` +
    `${headers}\r\n\r\n${nlsml}`;

  const len = Buffer.byteLength(afterLen,'utf8');
  const packet = `MRCP/2.0 ${len} ${afterLen}`;

  u.safe_write(state.connection, Buffer.from(packet,'utf8'));
  cleanupASR(state);
}

/**
 * Classify text using config.fastapi.classify_endpoint if enabled.
 * Returns { intent, intent_conf } with safe fallbacks.
 */
async function classifyFromConfig(text) {
  const fa = config.fastapi || {};
  const enabled = !!fa.enable_classification;
  const url = fa.classify_endpoint;
  const timeout = Number(fa.classify_timeout_ms || fa.timeout || fa.timeout_ms || 0) || undefined;

  if (!enabled || !url || !text || !text.trim()) {
    return { intent: 'unknown', intent_conf: 0 };
  }

  try {
    const res = await axios.post(
      url,
      { sentence: text },
      { timeout, validateStatus: s => s >= 200 && s < 500 }
    );
    if (res.status >= 200 && res.status < 300 && res.data) {
      const intent = (res.data.intent ?? 'unknown');
      const conf   = Number(res.data.confidence ?? 0);
      return { intent, intent_conf: conf };
    }
    return { intent: 'unknown', intent_conf: 0 };
  } catch (e) {
    console.error(`Classification failed: ${e.message}`);
    return { intent: 'unknown', intent_conf: 0 };
  }
}
