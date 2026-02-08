require('magic-globals')
const path = require('path')
const assert = require('assert')

const dgram = require('dgram')
const RtpSession = require('./rtp-session.js')
const { logger, log: winLog } = require('./logger.js');
const u = require('./utils.js');

const FILE = u.filename();

// **FIX: Add line counter for logging**
let logLineCounter = 0;
const getLogLine = () => ++logLineCounter;

// **FIX: Proper log function**
const log = (level, entity, msg, extra = {}) => 
    winLog(getLogLine(), level, entity, `(${FILE}:${getLogLine()}) ${msg}`, extra);

async function alloc_rtp_sessions(port_numbers, addr) {
    var alloc_udp_port = (port_number, addr) => {
        return new Promise((resolve, reject) => {
            const socket = dgram.createSocket('udp4')

            socket.once('error', (err) => {
                socket.close()
                log('error', 'rtp_utils', `Failed to bind UDP socket on port ${port_number}: ${err.message}`, {
                    port: port_number,
                    address: addr,
                    stack: err.stack
                });
                reject(err)
            })

            socket.once('listening', () => {
                const address = socket.address();
                log('debug', 'rtp_utils', `UDP socket bound successfully`, {
                    port: port_number,
                    address: addr,
                    actualAddress: address.address,
                    actualPort: address.port
                });
                resolve(socket)
            })

            socket.bind(port_number, addr)
        })
    }

    return new Promise(async (resolve, reject) => {
        var rtp_sessions = []
        
        log('info', 'rtp_utils', `Starting RTP session allocation`, {
            portCount: port_numbers.length,
            portRange: `${port_numbers[0]}-${port_numbers[port_numbers.length-1]}`,
            address: addr
        });

        for (let i = 0; i < port_numbers.length; i++) {
            var port_number = port_numbers[i]
            
            log('debug', 'rtp_utils', `Allocating RTP session ${i}`, {
                sessionIndex: i,
                port: port_number,
                address: addr
            });

            try {
                var socket = await alloc_udp_port(port_number, addr)
                
                // **FIX: Extract useful info from socket instead of logging object**
                const socketInfo = socket.address();
                log('info', 'rtp_utils', `RTP session ${i} allocated successfully`, {
                    sessionIndex: i,
                    localAddress: socketInfo.address,
                    localPort: socketInfo.port,
                    family: socketInfo.family
                });
                
                rtp_sessions.push(new RtpSession(socket, i))
                
            } catch (err) {
                log('error', 'rtp_utils', `Failed to allocate RTP session ${i}: ${err.message}`, {
                    sessionIndex: i,
                    port: port_number,
                    address: addr,
                    allocatedSessions: rtp_sessions.length,
                    stack: err.stack
                });
                
                // Clean up any already allocated sessions
                rtp_sessions.forEach((session, idx) => {
                    try {
                        if (session.socket) {
                            session.socket.close();
                            log('debug', 'rtp_utils', `Cleaned up RTP session ${idx} during error recovery`);
                        }
                    } catch (cleanupErr) {
                        log('warn', 'rtp_utils', `Error cleaning up RTP session ${idx}: ${cleanupErr.message}`);
                    }
                });
                
                reject(`Could not allocate RTP port range. ${err.message}`)
                break
            }
        }
        
        log('info', 'rtp_utils', `RTP session allocation completed successfully`, {
            totalSessions: rtp_sessions.length,
            addressRange: addr,
            portRange: `${port_numbers[0]}-${port_numbers[port_numbers.length-1]}`
        });
        
        resolve(rtp_sessions)
    })
}

module.exports = {
    alloc_rtp_sessions,
}

