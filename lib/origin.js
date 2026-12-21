'use strict';

// The gate on every write the API accepts.
//
// The API has no auth — it is a loopback board — so two request headers are all
// that stands between it and a page on another origin. Neither is forgeable by
// the attacker that matters here:
//
//   Origin  A browser stamps this on a cross-origin request itself; script
//           cannot set or remove it. A caller that is not a browser sends none
//           at all, which is how the CLI and the hooks get through.
//   Host    Defends the DNS-rebinding case, where a page on evil.com resolves
//           that name to 127.0.0.1 and so IS same-origin by the browser's
//           reckoning. Its Origin then looks fine; its Host still says
//           evil.com.
//
// Both must pass, and they are checked for every request that is not a GET.
// A GET has its Host checked only; see allowsRequest.
// This used to guard only the open-folder endpoint, on the reasoning that
// launching a process deserved more care than "mutating board data" — but the
// data endpoints include DELETE /api/cards/:id and /api/archive-done, and a
// cross-origin form POST reaches those with no preflight at all: a "simple
// request" with Content-Type: text/plain still parses as JSON on the way in.
// Losing a card is not less bad than opening a folder.
//
// It lives in its own module, as a pure function of the request headers and a
// port, so the decision can be tested without starting a server. The route
// tests (test/server-routes.test.js) cover the transport; the rules are pinned
// in test/origin.test.js.
//
// The port is an argument, and the server passes the one its socket actually
// bound (server.address().port). This module used to fall back to
// config.resolvePort(), which reads PORT or data/server.port again on every
// request: a change to that file while the server ran made every browser
// write compare against a port nothing was listening on, and fail with a 403.

// Is this request's Origin one of ours? An absent Origin means a non-browser
// caller (the CLI, the hooks, curl); the Host check still applies to it.
//
// Deliberately an exact string match against the two origins this server can be
// reached on, not a prefix or a substring test: "http://127.0.0.1.evil.com" and
// "http://evil.com#http://127.0.0.1:4787" both contain a trusted origin and
// neither is one. The literal string "null" — what a sandboxed iframe or some
// cross-site redirects send — is a value, not an absence, so it falls through
// to the comparison and is refused.
//
// With no usable port (not yet listening, or a caller that left it out) no
// Origin can match, so a browser request is refused. That is the safe way for
// a missing argument to fail; the CLI sends no Origin and is not affected.
function isTrustedOrigin(req, port) {
  const origin = req && req.headers ? req.headers.origin : undefined;
  if (origin === undefined) return true;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
  return origin === 'http://127.0.0.1:' + port || origin === 'http://localhost:' + port;
}

// Is the Host header one of ours? Strips the port, and the brackets an IPv6
// literal arrives in ("[::1]:4787" -> "::1").
//
// Compared case-sensitively, so "LOCALHOST" is refused. Host is nominally
// case-insensitive, but every browser lowercases it, so the only caller this
// can turn away is a hand-written one — and being refused is the safe way for
// that to go wrong.
function isLoopbackHost(req) {
  const raw = req && req.headers ? req.headers.host : '';
  const host = String(raw || '').replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
  return host === '127.0.0.1' || host === 'localhost' || host === '::1';
}

// The gate itself: both checks, for anything that writes.
function allowsWrite(req, port) {
  return isTrustedOrigin(req, port) && isLoopbackHost(req);
}

// What the router asks. A read needs a loopback Host and nothing more: a page
// on another origin cannot read the response anyway (the API sends no CORS
// headers), but a DNS-rebinding page is same-origin by the browser's reckoning
// and can, and since issue #48 GET /api/issues returns unreported security
// details. The Host check is what turns that page away. Everything else has to
// come from a trusted origin on a loopback host.
//
// The whole decision lives here rather than at each route so that a new write
// endpoint is covered the day it is added rather than the day someone
// remembers, which is how the gap this closes came about.
function allowsRequest(method, req, port) {
  if (method === 'GET') return isLoopbackHost(req);
  return allowsWrite(req, port);
}

// A second question, asked only of extension routes (/api/ext/…), on top of
// allowsRequest(): does the browser say this request comes from our own page?
//
// Why the core routes do not need it and these do. A GET passes the gate on
// its Host alone, because every core GET only reads, and with no CORS headers
// another origin cannot read the answer. That reasoning is about what the
// core's own handlers do. An extension writes its handlers itself, and a GET
// handler that changes something, or calls a service that costs money, could
// be started by any page the user has open: an <img src> pointing at the
// route is enough, and it sends no Origin header to refuse (PR #78 review,
// round 2). The rule "a GET handler must only read" is in the README, but a
// rule the host can enforce should not rest on every extension keeping it.
//
// Sec-Fetch-Site is a header the browser sets itself; script cannot set or
// remove it ("Sec-" names are forbidden to script). Its four values:
//
//   same-origin   the dashboard page asking its own server: allowed
//   none          the user asked directly (address bar, bookmark): allowed
//   same-site     another origin of the same site. For a loopback address
//                 that is ANOTHER PORT of 127.0.0.1 or localhost, so any
//                 other local web server: refused
//   cross-site    any other page: refused
//
// A request with no such header is allowed: that is the CLI, the hooks, curl,
// and a browser too old to send it (for which this adds nothing, and the gate
// above is what it was). Browsers send the header only to origins they count
// as trustworthy, and http://127.0.0.1 and http://localhost are on that list.
// Any value that is not exactly one of the two allowed words is refused,
// which is the safe way for a value this code does not know to fail.
//
// This is not a replacement for the Origin check on writes, and it is not
// applied to the core routes: it is one more thing an extension route has to
// pass, so nothing that passed the gate before is refused by the core now.
function allowsFetchSite(req) {
  const site = req && req.headers ? req.headers['sec-fetch-site'] : undefined;
  if (site === undefined) return true;
  return site === 'same-origin' || site === 'none';
}

module.exports = {
  isTrustedOrigin: isTrustedOrigin,
  isLoopbackHost: isLoopbackHost,
  allowsWrite: allowsWrite,
  allowsRequest: allowsRequest,
  allowsFetchSite: allowsFetchSite,
};
