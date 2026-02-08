require('dotenv').config();
process.env.DEBUG_ENTITIES = 'speechrecoger.js';
const { start, dispatch } = require('nact');
const system = start();

const { logger, log } = require('./src/logger');
const MT = require('./src/message_types');
const config = require('config');
const fs = require('fs');
const { startAdminServer } = require('./src/admin/server');

if (!fs.existsSync('./tmp')) fs.mkdirSync('./tmp');

const sip_server  = require('./src/actors/sip_server')(system);
const mrcp_server = require('./src/actors/mrcp_server')(system);

dispatch(sip_server,  { type: MT.START, data: { mrcp_server } });
dispatch(mrcp_server, { type: MT.START });

// **FIX: Use proper line number instead of null**
log(22, 'info', 'bootstrap', `Listening to SIP ${config.local_ip}:${config.sip_port}`);

if (config.admin?.enabled) {
  startAdminServer({ sip_server });
}

process.on('unhandledRejection', err => {
  logger.error('Unhandled promise rejection', { error: err.message, stack: err.stack });
});

process.on('uncaughtException', err => { 
  logger.error('Uncaught exception', { error: err.message, stack: err.stack }); 
  process.exit(1); 
});

