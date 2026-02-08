const assert = require('assert')

/**
 * Carrier-Grade MRCP Utils - Local Implementation
 * No external dependencies except Node.js built-ins
 * Enhanced version with proper protocol support and error handling
 */

/**
 * SDP Session Manager for Carrier-Grade Operations
 */
class SDPSessionManager {
    constructor() {
        this.sessions = new Map()
    }

    createSession(call_id) {
        const now = Date.now()
        const microseconds = process.hrtime.bigint()
        const unique_id = `${now}${microseconds.toString().slice(-6)}`
        
        const session_info = {
            session_id: unique_id,
            version: unique_id,
            created_at: now,
            call_id: call_id
        }
        
        this.sessions.set(call_id, session_info)
        return session_info
    }

    updateSessionVersion(call_id) {
        const session = this.sessions.get(call_id)
        if (session) {
            const now = Date.now()
            session.version = now.toString()
            session.last_modified = now
            return session
        }
        return null
    }

    getSession(call_id) {
        return this.sessions.get(call_id)
    }

    removeSession(call_id) {
        return this.sessions.delete(call_id)
    }
}

// Global session manager instance
const sdp_session_manager = new SDPSessionManager()

const parse_sdp = (s) => {
    if (!s || typeof s !== 'string') {
        throw new Error('Invalid SDP string provided')
    }

    var sdp = {
        media: []
    }
    var lines = s.split("\n")
    var media_id = -1
    
    try {
        lines.forEach(line => {
            var key = line.slice(0,1)
            var val = line.slice(2)
            if(val.slice(-1) == "\r") {
                val = val.slice(0,-1)
            }

            switch(key) {
            case 'c':
                var c = val.split(" ")
                assert(c.length == 3, `Invalid connection line: ${line}`)
                sdp.connection = {
                    ip: c[2]
                }
                break
            case 'm':
                var m = val.split(" ")
                var media = m[0]
                if(media == 'application') {
                    assert(m.length >= 3, `Invalid application media line: ${line}`)
                } else {
                    assert(m.length >= 4, `Invalid media line: ${line}`)
                }
                media_id++
                sdp.media[media_id] = {
                    type: m[0],
                    port: parseInt(m[1]),
                    protocol: m[2],
                    payloads: m.slice(3),
                }
                break
            case 'a':
                if (media_id >= 0) {  // Only add attributes if we have a media line
                    var a = val.split(":")
                    var k = a[0]
                    var v = a[1]
                    
                    switch (k) {
                    case 'resource':
                        sdp.media[media_id].resource = v
                        break
                    case 'setup':
                        sdp.media[media_id].setup = v
                        break
                    case 'connection':
                        sdp.media[media_id].connection = v
                        break
                    case 'direction':
                        sdp.media[media_id].direction = v
                        break
                    case 'channel':
                        sdp.media[media_id].channel = v
                        break
                    }
                }
                break
            }
        })
    } catch (error) {
        throw new Error(`SDP parsing failed: ${error.message}`)
    }
    
    return sdp
}

const gen_offer_sdp = (resource_type, local_ip, local_rtp_port, payloads) => {
    if (!resource_type || !local_ip || !local_rtp_port || !payloads) {
        throw new Error('Missing required parameters for SDP generation');
    }

    const now = Date.now();
    const microseconds = process.hrtime.bigint();
    const unique_session_id = `${now}${microseconds.toString().slice(-6)}`;

    const payload_ids = payloads.map(p => p.id).join(" ");
    const rtpmaps = payloads.map(p => `a=rtpmap:${p.id} ${p.codec_name}/${p.clock_rate}`).join("\n");

    return [
        'v=0',
        `o=mrcp_client ${unique_session_id} ${unique_session_id} IN IP4 ${local_ip}`,
        's=-',
        `c=IN IP4 ${local_ip}`,
        't=0 0',
        'm=application 9 TCP/MRCPv2 1',
        'a=setup:active',
        'a=connection:new',
        `a=resource:${resource_type}`,
        'a=cmid:1',
        `m=audio ${local_rtp_port} RTP/AVP ${payload_ids}`,
        rtpmaps,
        `a=${resource_type.endsWith('synth') ? 'recvonly' : 'sendonly'}`,
        'a=mid:1'
    ].join('\r\n') + '\r\n';
};


/**
 * Generate SDP Answer with Proper Session Management
 * No hardcoded values - all session IDs are unique and RFC compliant
 */
const gen_answer_sdp = (local_ip, mrcp_port, rtp_port, connection, channel_identifier, resource_type, payload, session_info = null) => {
    if (!local_ip || !mrcp_port || !rtp_port || !connection || !channel_identifier || !resource_type || !payload) {
        throw new Error('Missing required parameters for answer SDP generation')
    }

    // Generate unique session identifiers (RFC 4566 compliant)
    let unique_session_id, unique_version
    
    if (session_info) {
        unique_session_id = session_info.session_id
        unique_version = session_info.version
    } else {
        // Fallback for backward compatibility
        const now = Date.now()
        const microseconds = process.hrtime.bigint()
        unique_session_id = `${now}${microseconds.toString().slice(-6)}`
        unique_version = unique_session_id
    }

    return 'v=0\r\n' +
    `o=mrcp_server ${unique_session_id} ${unique_version} IN IP4 ${local_ip}\r\n` +
    "s=MRCP Session\r\n" +
    `c=IN IP4 ${local_ip}\r\n` +
    't=0 0\r\n' +
    `m=application ${mrcp_port} TCP/MRCPv2 1\r\n` +
    'a=setup:passive\r\n' +
    `a=connection:${connection}\r\n` +
    `a=channel:${channel_identifier}\r\n` +
    'a=cmid:1\r\n' +
    `m=audio ${rtp_port} RTP/AVP ${payload.id}\r\n` +
    `a=rtpmap:${payload.id} ${payload.codec_name}/${payload.clock_rate}\r\n` +
    `a=${resource_type.endsWith('synth') ? 'sendonly' : 'recvonly'}\r\n` +
    'a=mid:1\r\n'
}

/**
 * Carrier-Grade SDP Offer Matcher
 * Supports both RTP/AVP and RTP/SAVP protocols
 * No external dependencies - pure JavaScript implementation
 */
const offer_sdp_matcher = (offer_sdp, data) => {
    if (!offer_sdp || !data) {
        console.error('Invalid parameters for SDP matching');
        return false;
    }

    try {
        // Extract connection IP
        if (offer_sdp.connection && offer_sdp.connection.ip) {
            data.remote_ip = offer_sdp.connection.ip;
        } else {
            console.error('Missing connection IP in SDP offer');
            return false;
        }

        // Find audio and application media lines
        let audio_media = null;
        let app_media = null;

        if (offer_sdp.media && Array.isArray(offer_sdp.media)) {
            for (let media of offer_sdp.media) {
                if (media.type === 'audio') {
                    audio_media = media;
                } else if (media.type === 'application' && media.protocol === 'TCP/MRCPv2') {
                    app_media = media;
                }
            }
        } else {
            console.error('No media lines found in SDP offer');
            return false;
        }

        // Audio Media Extraction and Validation
        if (audio_media) {
            if (!audio_media.port || isNaN(audio_media.port)) {
                console.error('Invalid or missing audio port in SDP');
                return false;
            }
            data.remote_rtp_port = parseInt(audio_media.port);

            const supported_protocols = ['RTP/AVP', 'RTP/SAVP'];
            if (supported_protocols.includes(audio_media.protocol)) {
                data.audio_protocol = audio_media.protocol;
                console.log(`Accepting audio protocol: ${audio_media.protocol}`);
            } else {
                console.error(`Unsupported audio protocol: ${audio_media.protocol}`);
                return false;
            }

            data.rtp_payloads = audio_media.payloads || [];
            if (!data.rtp_payloads.length) {
                console.error('No RTP payload types found in SDP');
                return false;
            }
        } else {
            console.error('No audio media line found in SDP offer');
            return false;
        }

        // Application (MRCP) Media Extraction and Validation
        if (app_media) {
            if (!app_media.port || isNaN(app_media.port)) {
                console.error('Invalid or missing MRCP application port in SDP');
                return false;
            }
            data.remote_mrcp_port = parseInt(app_media.port);
            data.resource = app_media.resource;
            data.connection = app_media.connection;
            data.mrcp_setup = app_media.setup || 'active';

            const supported_resources = ['speechrecog', 'speechsynth'];
            if (!data.resource || !supported_resources.includes(data.resource)) {
                console.error(`Unsupported or missing MRCP resource: ${data.resource}`);
                return false;
            }
        } else {
            console.error('No MRCP application media line found in SDP offer');
            return false;
        }

        // Final Validation Check for Production Robustness
        const required_fields = ['remote_ip', 'remote_rtp_port', 'rtp_payloads', 'resource', 'remote_mrcp_port'];
        for (let field of required_fields) {
            if (!data[field]) {
                console.error(`Missing required field after SDP parsing: ${field}`);
                return false;
            }
        }

        console.log(' SDP offer matching successful:', {
            remote_ip: data.remote_ip,
            remote_rtp_port: data.remote_rtp_port,
            audio_protocol: data.audio_protocol,
            resource: data.resource,
            mrcp_port: data.remote_mrcp_port,
            payloads: data.rtp_payloads.join(', ')
        });

        return true;

    } catch (error) {
        console.error(' SDP matching error:', error.message);
        return false;
    }
};


const answer_sdp_matcher = (answer_sdp, data) => {
    if (!answer_sdp || !data) {
        console.error('answer_sdp_matcher: Missing SDP answer or data.');
        return false;
    }

    try {
        // Validate media lines
        let audio_media = answer_sdp.media.find(m => m.type === 'audio');
        let app_media = answer_sdp.media.find(m => m.type === 'application' && m.protocol === 'TCP/MRCPv2');

        if (!audio_media || !app_media) {
            console.error('answer_sdp_matcher: Missing audio or application media lines.');
            return false;
        }

        // Validate protocol consistency
        const expected_protocols = ['RTP/AVP', 'RTP/SAVP'];
        if (!expected_protocols.includes(audio_media.protocol)) {
            console.error(`answer_sdp_matcher: Unsupported audio protocol ${audio_media.protocol}`);
            return false;
        }

        // Validate port ranges
        if (isNaN(audio_media.port) || audio_media.port < 1024) {
            console.error(`answer_sdp_matcher: Invalid audio port ${audio_media.port}`);
            return false;
        }

        if (isNaN(app_media.port) || app_media.port < 1024) {
            console.error(`answer_sdp_matcher: Invalid MRCP port ${app_media.port}`);
            return false;
        }

        // Validate codec payload match
        const expected_payload = data.selected_payload.toString();
        if (!audio_media.payloads.includes(expected_payload)) {
            console.error(`answer_sdp_matcher: Answer payload mismatch. Expected ${expected_payload}, got ${audio_media.payloads}`);
            return false;
        }

        // Validate essential MRCP attributes
        const required_attributes = ['setup', 'connection', 'channel'];
        for (let attr of required_attributes) {
            if (!app_media[attr]) {
                console.error(`answer_sdp_matcher: Missing MRCP attribute '${attr}'`);
                return false;
            }
        }

        // Validate MRCP resource match
        if (app_media.resource !== data.resource) {
            console.error(`answer_sdp_matcher: MRCP resource mismatch. Expected ${data.resource}, got ${app_media.resource}`);
            return false;
        }

        // Validate connection IP
        if (!answer_sdp.connection || !answer_sdp.connection.ip) {
            console.error('answer_sdp_matcher: Missing connection IP in answer SDP.');
            return false;
        }

        data.client_ip = answer_sdp.connection.ip;
        data.client_audio_port = audio_media.port;
        data.client_mrcp_port = app_media.port;

        console.info('answer_sdp_matcher: SDP answer successfully validated:', {
            client_ip: data.client_ip,
            audio_port: data.client_audio_port,
            mrcp_port: data.client_mrcp_port,
            payload: expected_payload
        });

        return true;

    } catch (error) {
        console.error('answer_sdp_matcher: Exception during validation:', error.message);
        return false;
    }
};


module.exports = {
    parse_sdp,
    gen_offer_sdp,
    gen_answer_sdp,
    offer_sdp_matcher,
    answer_sdp_matcher,
    sdp_session_manager  // Export session manager for external use
}
