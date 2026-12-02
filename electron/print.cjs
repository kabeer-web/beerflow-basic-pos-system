"use strict";
/* eslint-disable @typescript-eslint/no-require-imports -- Electron main-process CommonJS module */
/**
 * Printing helpers that do not need Electron itself (so they can be unit-tested with plain Node).
 *  - validateTarget: only well-formed host/port values reach the network.
 *  - sendRawToNetwork: send ESC/POS bytes to a LAN thermal printer (usually TCP 9100).
 */
const net = require("net");

const MAX_BYTES = 2 * 1024 * 1024;
const HOST_RE = /^(?:\d{1,3}(?:\.\d{1,3}){3}|[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?)$/;

function validateTarget(host, port) {
  if (typeof host !== "string" || !HOST_RE.test(host.trim())) return "That printer address isn't valid.";
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host.trim()) && host.trim().split(".").some(function (p) { return Number(p) > 255; })) {
    return "That printer address isn't valid.";
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) return "The printer port must be between 1 and 65535.";
  return null;
}

function friendlyError(err) {
  var code = err && err.code ? String(err.code) : "";
  if (code === "ECONNREFUSED") return { code: "refused", error: "The printer refused the connection. Check the IP address and that port 9100 is enabled on the printer." };
  if (code === "EHOSTUNREACH" || code === "ENETUNREACH") return { code: "unreachable", error: "The printer can't be reached. Check that it is switched on and on the same network." };
  if (code === "ENOTFOUND") return { code: "not-found", error: "That printer name could not be found on the network." };
  if (code === "ETIMEDOUT" || code === "TIMEOUT") return { code: "timeout", error: "The printer did not answer in time. Check the cable / Wi-Fi and try again." };
  if (code === "ECONNRESET" || code === "EPIPE") return { code: "disconnected", error: "The printer disconnected while printing. Check it and print again." };
  return { code: "error", error: "Printing failed: " + (err && err.message ? err.message : String(err)) };
}

/** Resolves { ok:true, bytes } or { ok:false, code, error }. Never throws. */
function sendRawToNetwork(options) {
  var host = String(options.host || "").trim();
  var port = Number(options.port);
  var data = options.data;
  var timeoutMs = options.timeoutMs || 6000;
  return new Promise(function (resolve) {
    var invalid = validateTarget(host, port);
    if (invalid) return resolve({ ok: false, code: "invalid", error: invalid });
    if (!Buffer.isBuffer(data) || data.length === 0) return resolve({ ok: false, code: "empty", error: "There is nothing to print." });
    if (data.length > MAX_BYTES) return resolve({ ok: false, code: "too-large", error: "The receipt is too large to print." });
    var done = false;
    var socket = new net.Socket();
    function finish(result) {
      if (done) return;
      done = true;
      socket.destroy();
      resolve(result);
    }
    socket.setTimeout(timeoutMs, function () {
      finish(Object.assign({ ok: false }, friendlyError({ code: "TIMEOUT" })));
    });
    socket.once("error", function (err) {
      finish(Object.assign({ ok: false }, friendlyError(err)));
    });
    socket.once("close", function (hadError) {
      // A close before our data was flushed means the printer dropped the connection.
      if (!done && hadError) finish(Object.assign({ ok: false }, friendlyError({ code: "ECONNRESET" })));
    });
    socket.connect(port, host, function () {
      socket.end(data, function () {
        // end() flushes and half-closes; give the printer a moment to take the data.
        setTimeout(function () {
          finish({ ok: true, bytes: data.length });
        }, 150);
      });
    });
  });
}

module.exports = { validateTarget, sendRawToNetwork, friendlyError, MAX_BYTES };
