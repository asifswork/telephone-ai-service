// config/default.js

const ASTERISK_IP    = process.env.ASTERISK_IP    || '';
const LOCAL_MRCP_IP  = process.env.LOCAL_MRCP_IP  || '0.0.0.0';
const PUBLIC_MRCP_IP = process.env.PUBLIC_MRCP_IP || LOCAL_MRCP_IP;
const ASR_IP         = process.env.ASR_IP         || '127.0.0.1';
const ADMIN_ALLOWED  = process.env.ADMIN_ALLOWED_IPS
  ? process.env.ADMIN_ALLOWED_IPS.split(',').map(s => s.trim()).filter(Boolean)
  : [];
const ADMIN_USERS_JSON = process.env.ADMIN_USERS_JSON || '';
let ADMIN_USERS = [];
try {
  const parsed = JSON.parse(ADMIN_USERS_JSON);
  if (Array.isArray(parsed)) ADMIN_USERS = parsed;
} catch {}
const ADMIN_AUDIT_ENABLED = process.env.ADMIN_AUDIT_ENABLED
  ? process.env.ADMIN_AUDIT_ENABLED !== 'false'
  : true;
const ADMIN_AUDIT_RETENTION_DAYS = Number(process.env.ADMIN_AUDIT_RETENTION_DAYS || 30);
const ASR_MODELS = process.env.ASR_MODELS
  ? process.env.ASR_MODELS.split(',').map(s => s.trim()).filter(Boolean)
  : ['default'];
const DEFAULT_ASR_MODEL = process.env.DEFAULT_ASR_MODEL || ASR_MODELS[0];

module.exports = {
  local_ip     : LOCAL_MRCP_IP,
  public_ip    : PUBLIC_MRCP_IP,
  sip_port     : 8060,
  sip_transport: 'udp',
  mrcp_port    : 8888,

  rtp_lo_port  : 10000,
  rtp_hi_port  : 10100,
  rtp_timeout  : 30000,
  rtp_activity_grace_ms : 1500,
  rtp_min_session_age_ms: 3000,

  timeouts: {
    recognition_timeout_ms     : 7000, // t=
    speech_complete_timeout_ms : 5000, // sct=
    no_input_timeout_ms        : 4000, // nit=
    start_input_timers         : true,  // sit>0
    silence_timeout_ms         : 5000,
    asr_request_timeout_ms     : 1000
  },

  mrcp_defaults: {
    barge_in : 0,   // b=0
    start_input_mode: 3,   // sit=3
    nit_ms  : 5000,
    sct_ms  : 5000,
    t_ms    : 7000
  },

  genesys_compatibility: {
    enable_dtmf_recognition  : true,
    support_barge_in         : true,
    enable_start_input_timers: true,
    max_concurrent_sessions  : 100,
    session_timeout          : 60000,
    recognition_timeout      : 60000,
    no_input_timeout         : 15000,
    enable_intent_headers    : true
  },

  security: {
    allowed_ips: [
      '10.0.0.0/8',
      '172.16.0.0/12',
      '192.168.0.0/16',
      '127.0.0.1',
      `${ASTERISK_IP}/32`
    ],
    enable_tls  : false,
    require_auth: false
  },

  default_sr_engine: 'fastapi',
  default_ss_engine: 'espeak',

  fastapi: {
    asr_ip           : `${ASR_IP}`,
    enabled          : true,
    ws_endpoint      : `ws://${ASR_IP}:8005/transcribe-stream`,
    http_endpoint    : `http://${ASR_IP}:8005/transcribe-chunk`,
    classify_endpoint: `http://${ASR_IP}:8005/classify`,
    health_endpoint  : `http://${ASR_IP}:8005/health`,

    timeout           : 30000,
    reconnect_attempts: 3,
    reconnect_delay   : 1000,

    chunk_duration_ms : 200,
    min_chunk_size    : 320,

    mode              : 'websocket',
    fallback_to_http  : true,

    enable_classification: true,
    default_language     : 'ar-SA'
  },

  speech_recognition: {
    default_language : 'ar-SA',
    supported_languages: ['ar-SA','en-US','fr-FR'],
    default_model    : DEFAULT_ASR_MODEL,
    supported_models : ASR_MODELS,
    vad_enabled      : true,
    silence_timeout  : 5000,
    max_recognition_time: 7000,
    no_input_timeout : 4000,
    enable_partial_results: false,
    confidence_threshold: 0.3,
    enable_intent_classification: true,
    end_of_input_guard_ms: 1000,
    require_final: false,        // avoid waiting forever

  },

  admin: {
    enabled: true,
    host: '0.0.0.0',
    port: 9090,
    auth_token: process.env.ADMIN_AUTH_TOKEN || '',
    allowed_ips: ADMIN_ALLOWED,
    users: ADMIN_USERS,
    audit_enabled: ADMIN_AUDIT_ENABLED,
    audit_retention_days: ADMIN_AUDIT_RETENTION_DAYS
  },

  observability: {
    enable_metrics: true,
    enable_events_ws: true,
    events_max: 500
  },

  logging: {
    level: 'debug',
    enable_genesys_logs : true,
    log_rtp_stats       : true,
    log_session_details : true
  },

  performance: {
    max_sessions_per_core: 25,
    enable_session_pooling: true,
    rtp_buffer_size: 8192,
    websocket_ping_interval: 30000
  }
};
