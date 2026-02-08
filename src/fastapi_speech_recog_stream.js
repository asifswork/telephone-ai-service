// src/fastapi_speech_recog_stream.js – config-driven, no hard-coded timeouts
const { Transform } = require('stream');
const WebSocket = require('ws');
const axios = require('axios');
const FormData = require('form-data');
const logger = require('./logger.js');
const u = require('./utils.js');

const FILE = u.filename();
let logLineCounter = 0;
const getLogLine = () => ++logLineCounter;
const log = (level, entity, msg, extra = {}) => {
  logger.log(getLogLine(), level, entity, msg, extra);
};

// Global session tracking
const activeSessions = new Set();
const terminatedSessions = new Set();

class FastApiSpeechRecogStream extends Transform {
  constructor(uuid, language, context, cfg) {
    super();
    this.uuid = uuid;
    this.language = language || 'ar-SA';
    this.context = context;
    this.config = cfg || {};
    this.model = this.config.model || undefined;

    // All settings come from this.config (fed by config.asr)
    this.mode = this.config.mode || 'websocket';                       // default mode
    this.fallbackToHttp = !!this.config.fallback_to_http;
    this.wsUrl = this.config.ws_endpoint;
    this.httpUrl = this.config.http_endpoint;

    // Connection state
    this.ws = null;
    this.isReady = false;
    this.hasStartedInput = false;
    this.isTerminated = false;

    // Reconnect & buffering
    this.reconnectAttempts = 0;
    this.maxReconnectAttempts = this.config.reconnect_attempts || 0;   // 0 = no reconnects
    this.audioBuffer = Buffer.alloc(0);
    this.lastProcessTime = 0;
    this.chunkDuration = this.config.chunk_duration_ms || 200;
    this.minChunkSize = this.config.min_chunk_size || 320;
    this.isProcessing = false;

    // Results
    this.partialResults = [];
    this.bestResult = { transcript: '', confidence: 0.0 };
    this.lastActivityTime = Date.now();
    this.hasSentFinalResult = false;

    // Track session
    activeSessions.add(this.uuid);
    terminatedSessions.delete(this.uuid);

    this.init();
  }

  init() {
    log('info', this.uuid, `FastAPI ASR initializing in ${this.mode} mode`);
    if (this.mode === 'websocket') this.initWebSocket();
    else this.initHttp();
  }

  initWebSocket() {
    this.connectWebSocket();
  }

  initHttp() {
    log('info', this.uuid, 'FastAPI ASR initialized for HTTP mode');
    setTimeout(() => {
      this.isReady = true;
      this.emit('ready');
    }, 10);
  }

  connectWebSocket() {
    if (this.isTerminated || terminatedSessions.has(this.uuid)) {
      log('info', this.uuid, 'Session terminated - not connecting WebSocket');
      return;
    }
    if (!this.wsUrl) {
      log('error', this.uuid, 'ws_endpoint not configured');
      return;
    }

    try {
      const wsUrl = new URL(this.wsUrl);
      wsUrl.searchParams.set('session_id', this.uuid);
      wsUrl.searchParams.set('language', this.language);
      if (this.model) wsUrl.searchParams.set('model', this.model);
      log('info', this.uuid, `Connecting to FastAPI WebSocket: ${wsUrl.toString()}`);

      this.ws = new WebSocket(wsUrl.toString());

      this.ws.on('open', () => {
        log('info', this.uuid, 'FastAPI ASR WebSocket connected successfully');
        this.reconnectAttempts = 0;
        this.isReady = true;
        this.emit('ready');
      });

      this.ws.on('message', (data) => this.handleWebSocketMessage(data));

      this.ws.on('error', (error) => {
        log('error', this.uuid, `FastAPI ASR WebSocket error: ${error.message}`, {
          errorCode: error.code,
          stack: error.stack
        });
        this.handleWebSocketDisconnection();
      });

      this.ws.on('close', () => {
        log('info', this.uuid, 'FastAPI ASR WebSocket closed');
        this.isReady = false;
        this.handleWebSocketDisconnection();
      });

    } catch (error) {
      log('error', this.uuid, `Error creating WebSocket connection: ${error.message}`, { stack: error.stack });
      this.handleWebSocketDisconnection();
    }
  }

  handleWebSocketMessage(data) {
    if (this.isTerminated || !this.partialResults) {
      log('debug', this.uuid, 'Ignoring WebSocket message - session terminated');
      return;
    }

    try {
      const result = JSON.parse(data);

      switch (result.type) {
        case 'ready':
          log('debug', this.uuid, 'FastAPI ASR ready for audio');
          break;

        case 'partial': {
          const t = result.transcription || result.text || result.txt || '';
          const c = result.confidence || result.conf || 0.0;
          if (t && t.trim()) {
            log('debug', this.uuid, `Partial result: "${t}" (conf: ${c})`);
            this.updateBestResult(t, c);
            this.emit('partial_result', { transcript: t, confidence: c, is_partial: true });
          }
          break;
        }

        case 'result': {
const t = result.transcript || result.text || result.transcription || '';
const c = result.asr_confidence || result.confidence || 0.0;
if (t && t.trim() && !this.isTerminated) {
log('info', this.uuid, `Unified result (treated as PARTIAL): "${t}" (ASR: ${c})`);
this.updateBestResult(t, c);
// forward as partial so the actor can cancel its silence timer
this.emit('partial_result', { transcript: t, confidence: c, is_partial: true });
 }
          break;
        }

        case 'final': {
          const t = result.transcription || result.text || result.txt || '';
          const c = result.confidence || result.conf || 0.0;
          if (t && t.trim() && !this.isTerminated) {
            log('info', this.uuid, `Final result: "${t}" (conf: ${c})`);
            this.hasSentFinalResult = true;
            this.emit('data', { transcript: t, confidence: c, is_final: true });
          } else {
            this.sendConsolidatedResult();
          }
          break;
        }

        case 'keepalive':
          log('debug', this.uuid, 'Received keepalive from server');
          break;

        default:
          log('debug', this.uuid, `Unhandled message type: ${result.type}`, { result });
          break;
      }

    } catch (error) {
      log('error', this.uuid, `Error parsing WebSocket message: ${error.message}`, {
        rawData: data.toString(),
        stack: error.stack
      });
    }
  }

  updateBestResult(transcript, confidence) {
    if (!this.partialResults || this.isTerminated) {
      log('debug', this.uuid, 'Skipping result update - session terminated');
      return;
    }
    this.partialResults.push({ transcript, confidence, timestamp: Date.now() });
    if (confidence > this.bestResult.confidence || !this.bestResult.transcript) {
      this.bestResult = { transcript, confidence };
    }
    this.lastActivityTime = Date.now();
  }

  sendConsolidatedResult() {
    if (this.hasSentFinalResult || this.isTerminated) return true;

    if (this.bestResult.transcript && this.bestResult.transcript.trim()) {
      log('info', this.uuid, `Sending consolidated result: "${this.bestResult.transcript}" (conf: ${this.bestResult.confidence})`);
      this.hasSentFinalResult = true;
      this.emit('data', { transcript: this.bestResult.transcript, confidence: this.bestResult.confidence, is_final: true });
      return true;
    } else if (this.partialResults && this.partialResults.length > 0) {
      const last = this.partialResults[this.partialResults.length - 1];
      log('info', this.uuid, `Sending last partial as final: "${last.transcript}" (conf: ${last.confidence})`);
      this.hasSentFinalResult = true;
      this.emit('data', { transcript: last.transcript, confidence: last.confidence, is_final: true });
      return true;
    }
    return false;
  }

  handleWebSocketDisconnection() {
    if (this.isTerminated || terminatedSessions.has(this.uuid)) {
      log('info', this.uuid, 'Session terminated - not reconnecting WebSocket');
      return;
    }
    if (!activeSessions.has(this.uuid)) {
      log('info', this.uuid, 'Session no longer active - not reconnecting WebSocket');
      return;
    }

    if (this.reconnectAttempts < (this.maxReconnectAttempts || 0)) {
      this.reconnectAttempts++;
      const delay = Math.min(1000 * Math.pow(2, this.reconnectAttempts - 1), 5000);
      log('info', this.uuid, `Reconnecting WebSocket in ${delay}ms (attempt ${this.reconnectAttempts}/${this.maxReconnectAttempts})`);
      setTimeout(() => this.connectWebSocket(), delay);
    } else if (this.fallbackToHttp) {
      log('warn', this.uuid, 'WebSocket failed, falling back to HTTP mode');
      this.mode = 'http';
      this.initHttp();
    } else {
      log('error', this.uuid, 'WebSocket connection failed and fallback disabled');
      this.emit('error', new Error('FastAPI ASR connection failed'));
    }
  }

  _transform(chunk, encoding, callback) {
    if (!this.isReady || this.isTerminated) return callback();

    if (!this.hasStartedInput) {
      this.hasStartedInput = true;
      this.emit('start_of_input');
    }

    if (this.mode === 'websocket') {
      if (this.ws && this.ws.readyState === WebSocket.OPEN && !this.isTerminated) {
        try { this.ws.send(chunk); } catch (e) { log('error', this.uuid, `WS send error: ${e.message}`, { stack: e.stack }); }
      }
    } else {
      this.handleHttpAudio(chunk);
    }
    callback();
  }

  handleHttpAudio(chunk) {
    if (this.isTerminated) return;
    this.audioBuffer = Buffer.concat([this.audioBuffer, chunk]);
    const now = Date.now();
    if (!this.isProcessing &&
        (this.audioBuffer.length >= this.minChunkSize) &&
        (now - this.lastProcessTime >= this.chunkDuration)) {
      this.processHttpAudio();
    }
  }

  async processHttpAudio() {
    if (this.isProcessing || this.audioBuffer.length === 0 || this.isTerminated) return;

    this.isProcessing = true;
    this.lastProcessTime = Date.now();

    const chunkSize = Math.min(this.audioBuffer.length, 8000);
    const audioChunk = this.audioBuffer.slice(0, chunkSize);
    this.audioBuffer = this.audioBuffer.slice(chunkSize);

    try {
      if (!this.httpUrl) {
        log('error', this.uuid, 'http_endpoint not configured');
        this.isProcessing = false;
        return;
      }
      log('debug', this.uuid, `Processing ${audioChunk.length} bytes via HTTP`);

      const form = new FormData();
      form.append('file', audioChunk, { filename: 'audio.wav', contentType: 'audio/wav' });
      form.append('session_id', this.uuid);
      if (this.model) form.append('model', this.model);

      // Timeout comes from this.config.timeout (may be undefined → no timeout)
      const response = await axios.post(this.httpUrl, form, {
        headers: form.getHeaders(),
        timeout: this.config.timeout
      });

      const result = response.data || {};
      const t = result.transcription || result.text || result.txt || '';
      const c = result.confidence || result.conf || 0.0;

      if (t && t.trim() && !this.isTerminated) {
        log('info', this.uuid, `HTTP result: "${t}" (conf: ${c})`);
        this.updateBestResult(t, c);
        this.emit('partial_result', { transcript: t, confidence: c, is_partial: true });
      }

    } catch (error) {
      log('error', this.uuid, `HTTP processing error: ${error.message}`, { stack: error.stack, chunkSize: audioChunk.length });
    }
    this.isProcessing = false;
  }

  terminate() {
    log('info', this.uuid, 'Terminating ASR session');
    this.isTerminated = true;
    activeSessions.delete(this.uuid);
    terminatedSessions.add(this.uuid);

    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      try {
        this.ws.send(JSON.stringify({ type: 'end', session_id: this.uuid }));
        this.ws.close();
      } catch (e) {
        log('error', this.uuid, `Error closing WebSocket: ${e.message}`, { stack: e.stack });
      }
    }
    this.end();
  }

  end() {
    if (this.isTerminated) { super.end(); return; }
    if (this.mode === 'websocket') this.endWebSocket();
    else super.end();
  }

  endWebSocket() {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      try {
        this.ws.send(JSON.stringify({ type: 'end', session_id: this.uuid }));
        setTimeout(() => { try { this.ws && this.ws.close(); } catch {} ; super.end(); }, 200);
      } catch (e) {
        log('error', this.uuid, `Error ending WebSocket session: ${e.message}`, { stack: e.stack });
        super.end();
      }
    } else {
      super.end();
    }
  }

  destroy() {
    log('info', this.uuid, 'Destroying ASR session');
    this.isTerminated = true;
    activeSessions.delete(this.uuid);
    terminatedSessions.add(this.uuid);
    if (this.ws) { try { this.ws.close(); } catch {} ; this.ws = null; }
    this.audioBuffer = Buffer.alloc(0);
    this.partialResults = [];
    this.bestResult = { transcript: '', confidence: 0.0 };
    super.destroy();
  }
}

// GC for terminated sessions
setInterval(() => {
  for (const id of terminatedSessions) terminatedSessions.delete(id);
}, 60000);

module.exports = FastApiSpeechRecogStream;
