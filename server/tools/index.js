'use strict';

const registry = require('./registry');
const { truncate } = require('./common');

module.exports = {
  ...registry,
  truncate,
};
