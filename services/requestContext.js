/**
 * ====================================================
 * services/requestContext.js
 *
 * Remembers the active industry for the whole life of one HTTP request,
 * so deep code (e.g. audit logging inside services) can tag its rows with
 * the right industry without every function having to pass it along.
 * ====================================================
 */
'use strict';

const { AsyncLocalStorage } = require('async_hooks');

const storage = new AsyncLocalStorage();

const runWithContext = (ctx, fn) => storage.run(ctx, fn);
const getContext = () => storage.getStore() || null;

module.exports = { runWithContext, getContext };