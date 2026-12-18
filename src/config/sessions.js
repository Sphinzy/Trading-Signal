'use strict';

const defaults = require('./defaults');

/**
 * Default session schedule (America/New_York wall-clock times, DST-aware via Luxon).
 * Reference times come from the ICT methodology; NY PM and Macros are off by default.
 */
module.exports = {
  SESSION_TIMEZONE: defaults.sessions.timezone,
  DEFAULT_SESSIONS: defaults.sessions.list,
  DEFAULT_MACROS: defaults.sessions.macros,
};
