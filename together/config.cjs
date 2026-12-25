// mods/Just-Enough-Setting/together/config.cjs
// Constants for the Listen Together client (main process).

'use strict';

/**
 * Official Canopy-Server default address. Replace this single constant when the
 * official deployment domain is provided; users can override it in the UI.
 */
const DEFAULT_SERVER_URL = 'https://canopy.minecraftmc22.top';

const HTTP_TIMEOUT_MS = 10000;
const RECONNECT_BASE_MS = 1500;
const RECONNECT_MAX_MS = 30000;
const PING_INTERVAL_MS = 20000;
const RPC_CHUNK_BYTES = 48 * 1024;
const MAX_STATUS_QUEUE = 200;
const MAX_STATUS_MESSAGES = 50;

/**
 * Mod-owned storage keys, on top of the server-mirrored ones in protocol.cjs
 * sessionStorageKeys. `consent` is the per-server policy consent record for the
 * Listen Together feature gate: only one record (the last accepted server) is
 * kept, and it never contains policy text — just the three updatedAt stamps.
 */
const sessionStorageKeys = Object.freeze({
    consent: 'together.consent.v1',
});

module.exports = {
    DEFAULT_SERVER_URL,
    HTTP_TIMEOUT_MS,
    RECONNECT_BASE_MS,
    RECONNECT_MAX_MS,
    PING_INTERVAL_MS,
    RPC_CHUNK_BYTES,
    MAX_STATUS_QUEUE,
    MAX_STATUS_MESSAGES,
    sessionStorageKeys,
};
