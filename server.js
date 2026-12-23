//
// This is a reference implementation of a playcast webserver.
// It is not suitable for use in production without additional work to
// tailor the implementation to your production environment, to enforce
// proper security around match data uploads, CDN integration, proper
// CDN configuration for HTTP status codes caching rules, proper CDN
// integration with your origin webserver, and numerous other work items.
//
// This implementation is intended to provide a reference vanilla environment
// that other developers can use either as a starting point for their development,
// or to experiment with small incremental changes primarily to help recreate and
// report any issues or feature requests around the playcast systems.
// Having easy steps to reproduce any issues in an environment close to vanilla game
// servers, vanilla game clients, and vanilla reference playcast webserver, is the
// best way to help Valve diagnose and address those issues or get feature requests
// implemented.
//

"use strict";

var crypto = require('crypto');
var http = require('http');
var zlib = require('zlib');
var querystring = require('querystring');
var fs = require('fs');
var path = require('path');

var PUBLIC_PAGE_FILE = path.join(__dirname, 'index.html');
var CHANNELS_FILE = path.join(__dirname, 'channels.json');
var lastGoodChannels = null;
function getAllowedChannels() {
    try {
        var allowed = JSON.parse(fs.readFileSync(CHANNELS_FILE, 'utf8')).allowed || [];
        if (!Array.isArray(allowed)) throw new Error('"allowed" must be a list');
        lastGoodChannels = allowed;
    } catch (e) {
        // A half-saved or mistyped edit must not open the relay to everyone, so keep the last list that worked
        console.log('Warning: Could not read channels.json, ' +
            (lastGoodChannels ? 'keeping the previous list' : 'allowing all channels') + '. Error: ' + e.message);
    }
    return lastGoodChannels; // null = allow all (never had a valid list)
}
getAllowedChannels(); // load at startup so there is a good list to fall back to

function envNumber(name, fallback) {
    var n = parseFloat(process.env[name]);
    return n > 0 ? n : fallback;
}

var port = envNumber('PORT', 8080);

// Limits that stop one bad client or a very long session from exhausting memory
var MAX_UPLOAD_BYTES = envNumber('MAX_UPLOAD_MB', 64) * 1024 * 1024;       // per uploaded field
var MAX_FRAGMENTS = Math.ceil(envNumber('MAX_FRAGMENTS', 7200));           // kept per channel, ~6 hours at 3s each
var MAX_MEMORY_BYTES = envNumber('MAX_MEMORY_MB', 1024) * 1024 * 1024;   // match data kept across all channels
var MIN_FRAGMENTS = 40;                                                    // never trim a channel below this (~2 minutes)
var CHANNEL_IDLE_MS = envNumber('CHANNEL_IDLE_MINUTES', 60) * 60 * 1000;   // free a channel this long after its last upload
var MAX_FRAGMENT_INDEX = 1000000;
var MAX_TRACKED_VIEWERS = 100000;

// Optional secret that game servers must send with every upload (tv_broadcast_origin_auth in CS2). Empty = no check.
var UPLOAD_PASSWORD = process.env.UPLOAD_PASSWORD || '';
var lastRejectedUploadLog = 0;

function isUploadAuthorized(request) {
    if (!UPLOAD_PASSWORD) return true;
    // compare hashes, so the response time reveals nothing about the password
    var sha256 = function (value) { return crypto.createHash('sha256').update(value).digest(); };
    return crypto.timingSafeEqual(sha256(String(request.headers['x-origin-auth'] || '')), sha256(UPLOAD_PASSWORD));
}

// Names the relay uses for its own bookkeeping, which uploads must not overwrite
var RESERVED_NAMES = ['__proto__', 'constructor', 'timestamp', 'cdndelay', 'signup_fragment'];

// In-memory storage of all match broadcast fragments, metadata, etc.
// Can easily hold many matches in-memory on modern computers, especially with compression
// (no prototype, so channel names like "__proto__" can't resolve to built-ins and bypass the whitelist)
var match_broadcasts = Object.create(null);
var channel_activity = Object.create(null); // { channel: time of last upload in ms }

// Example of how to support token_redirect (for CDN, unified playcast URL for the whole event, etc.)
var token_redirect_for_example = null;

// How long a CDN may reuse a response. Kept short because a new match on the same channel reuses the same URLs.
// Viewers of a match are all at about the same point, so this is enough for the CDN to serve nearly all of them.
var CACHE_FRAGMENT = 'public, max-age=30';
var CACHE_START = 'public, max-age=10';
var CACHE_SHORT = 'public, max-age=1';      // sync, and fragments that don't exist yet
var CACHE_NEVER = 'no-store';

var match_data_bytes = 0; // total size of stored match data, refreshed by trimMemory()

var stats = {	// Various stats that developers might want to track in their production environments
    post_field: 0, get_field: 0, get_start: 0, get_frag_meta: 0,
    sync: 0, not_found: 0, new_match_broadcasts: 0,
    err: [0, 0, 0, 0, 0],
    requests: 0, started: Date.now(), version: 1,
    // [FEATURE] LIVE VIEWERS: track unique IPs that synced or fetched fragments recently
    liveViewers: Object.create(null),   // { ip: { channel, time } }
    peakViewers: 0,    // all-time max concurrent viewers
    peakTime: null     // IST timestamp of peak
};


var VIEWER_TIMEOUT_MS = 45000;     // a viewer is "live" if seen within this window
var SYNC_FRAGMENTS_BEHIND = 6;     // new viewers start this many fragments behind the newest one
var BROADCAST_TIMEOUT_MS = 30000;  // a channel is "LIVE" if it received data within this window

var viewerEntries = 0; // number of keys in stats.liveViewers

function recordViewer(request, channel) {
    var ip = (request.headers['x-forwarded-for'] || request.socket.remoteAddress || 'unknown').split(',')[0].trim().slice(0, 64);
    if (!stats.liveViewers[ip] && viewerEntries >= MAX_TRACKED_VIEWERS) return;
    if (!stats.liveViewers[ip]) viewerEntries++;
    stats.liveViewers[ip] = { channel: channel, time: Date.now() };
}

// Drops expired viewers, updates the peak, and returns the current live viewer count
function refreshLiveViewers() {
    var cutoff = Date.now() - VIEWER_TIMEOUT_MS;
    var liveCount = 0;
    for (var ip in stats.liveViewers) {
        if (stats.liveViewers[ip].time > cutoff) liveCount++;
        else delete stats.liveViewers[ip];
    }
    viewerEntries = liveCount;
    if (liveCount > stats.peakViewers) {
        stats.peakViewers = liveCount;
        stats.peakTime = new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', hour12: true });
    }
    return liveCount;
}

// Frees the memory of channels whose broadcast ended long ago
function removeIdleChannels() {
    var cutoff = Date.now() - CHANNEL_IDLE_MS;
    for (var channel in match_broadcasts) {
        if (channel_activity[channel] < cutoff) {
            console.log("Removing idle match_broadcast '" + channel + "'");
            delete match_broadcasts[channel];
            delete channel_activity[channel];
        }
    }
}

function getFragmentBytes(fragmentRec) {
    var bytes = 0;
    for (var field in fragmentRec) {
        if (Buffer.isBuffer(fragmentRec[field])) bytes += fragmentRec[field].length;
    }
    return bytes;
}

// Keeps all channels together within MAX_MEMORY_BYTES by dropping the oldest fragments of whichever channel uses the most.
// Live viewers only need the newest fragments, so they are not affected.
function trimMemory() {
    var channels = [];
    match_data_bytes = 0;
    for (var channel in match_broadcasts) {
        var usage = { match: match_broadcasts[channel], fragments: [], next: 0, bytes: 0 };
        usage.match.forEach(function (fragmentRec, index) {
            var bytes = getFragmentBytes(fragmentRec);
            usage.bytes += bytes;
            if (index > 0) usage.fragments.push({ index: index, bytes: bytes }); // fragment 0 holds the start data
        });
        match_data_bytes += usage.bytes;
        channels.push(usage);
    }
    while (match_data_bytes > MAX_MEMORY_BYTES) {
        var largest = null;
        channels.forEach(function (usage) {
            if (usage.fragments.length - usage.next > MIN_FRAGMENTS && (!largest || usage.bytes > largest.bytes)) largest = usage;
        });
        if (!largest) break; // only the newest fragments are left
        var oldest = largest.fragments[largest.next++];
        delete largest.match[oldest.index];
        largest.bytes -= oldest.bytes;
        match_data_bytes -= oldest.bytes;
    }
}

setInterval(function () {
    trimMemory();
    refreshLiveViewers(); // keep the peak accurate even when nobody has /stats open
    removeIdleChannels();
}, 5000).unref();

function escapeHtml(value) {
    return String(value).replace(/[&<>"']/g, function (c) { return '&#' + c.charCodeAt(0) + ';'; });
}

function getLastReceivedTime(broadcasted_match) {
    // the newest fragment may still be uploading and have no timestamp yet
    for (var f = broadcasted_match.length - 1; f >= 0; f--) {
        if (broadcasted_match[f] && broadcasted_match[f].timestamp)
            return broadcasted_match[f].timestamp;
    }
    return 0;
}

function countViewersByChannel() {
    var counts = Object.create(null);
    for (var ip in stats.liveViewers) {
        var channel = stats.liveViewers[ip].channel;
        counts[channel] = (counts[channel] || 0) + 1;
    }
    return counts;
}

function isChannelLive(match) {
    return Date.now() - getLastReceivedTime(match) < BROADCAST_TIMEOUT_MS;
}

// Live matches for the public page, in the order of channels.json
function getLiveMatches() {
    var order = getAllowedChannels() || [];
    var viewers = countViewersByChannel();
    return Object.keys(match_broadcasts).filter(function (channel) {
        var match = match_broadcasts[channel];
        return match[0] && match[0].start != null && isChannelLive(match);
    }).sort(function (a, b) {
        return order.indexOf(a) - order.indexOf(b);
    }).map(function (channel) {
        var match = match_broadcasts[channel];
        return {
            channel: channel,
            map: String(match[0].map || ''),
            viewers: viewers[channel] || 0,
            ready: match.length - SYNC_FRAGMENTS_BEHIND >= match[0].signup_fragment // sync can answer now
        };
    });
}

function respondSimpleError(uri, response, code, explanation) {
    // if( uri ) console.log( uri + " => " + code + " " + explanation );
    response.writeHead(code, { 'X-Reason': explanation.replace(/[^\x20-\x7e]/g, '?'), 'Cache-Control': code == 404 ? CACHE_SHORT : CACHE_NEVER });
    response.end();
}

function checkFragmentCdnDelayElapsed(fragmentRec) {
    // Validate that any injected CDN delay has elapsed
    if (fragmentRec.cdndelay) {
        if (!fragmentRec.timestamp) {
            console.log("Refusing to serve cdndelay fragment without timestamp");
            return false;
        }
        else {
            var iusElapsedLiveMilliseconds = Date.now().valueOf() - (fragmentRec.cdndelay + fragmentRec.timestamp.valueOf());
            if (iusElapsedLiveMilliseconds < 0) {
                console.log("Refusing to serve cdndelay fragment due to " + iusElapsedLiveMilliseconds + " ms of delay remaining");
                return false; // refuse to serve the blob due to artificial CDN delay
            }
        }
    }
    return true;
}

function isSyncReady(f) {
    return f != null && typeof (f) == "object" && f.full != null && f.delta != null && f.tick != null && f.endtick != null
        && f.timestamp && checkFragmentCdnDelayElapsed(f);
}

function getMatchBroadcastEndTick(broadcasted_match) {
    for (var f = broadcasted_match.length - 1; f >= 0; f--) {
        if (broadcasted_match[f] && broadcasted_match[f].endtick)
            return broadcasted_match[f].endtick;
    }
    return 0;
}

function respondMatchBroadcastSync(param, response, broadcasted_match, token_redirect) {
    var nowMs = Date.now();
    // TODO: if you use this reference script in production (which you should not), make sure you set all the necessary headers for your CDN to relay the expiration headers to PoPs and clients

    var match_field_0 = broadcasted_match[0];
    if (match_field_0 != null && match_field_0.start != null) {
        var fragment = param.query.fragment == null ? null : parseInt(param.query.fragment, 10), frag = null;

        if (fragment == null) {
            // skip the last 3-4 fragments, to let the front-running clients get 404, and CDN wait for 3+ seconds, and re-try that fragment again
            // then go back another 3 fragments that are the buffer size for the client - we want to have the full 3 fragments ahead of whatever the user is streaming for the smooth experience
            // if we don't, then legit in-sync clients will often hit CDN-cached 404 on buffered fragments
            // [PATCH] DELAY: ~20 Seconds (High Stability).
            // Original: fragment = Math.max( 0, broadcasted_match.length - 8 );
            fragment = Math.max(0, broadcasted_match.length - SYNC_FRAGMENTS_BEHIND);

            if (fragment >= 0 && fragment >= match_field_0.signup_fragment) {
                // can't serve anything before the start fragment
                var f = broadcasted_match[fragment];
                if (isSyncReady(f))
                    frag = f;
            }
        }
        else {
            if (!(fragment >= match_field_0.signup_fragment)) // also covers a non-numeric fragment
                fragment = match_field_0.signup_fragment;

            for (; fragment < broadcasted_match.length; fragment++) {
                var f = broadcasted_match[fragment];
                if (isSyncReady(f)) {
                    frag = f;
                    break;
                }
            }
        }

        if (frag) {
            // found the fragment that we want to send out
            response.writeHead(200, { "Content-Type": "application/json", "Cache-Control": CACHE_SHORT });
            if (match_field_0.protocol == null)
                match_field_0.protocol = 5; // Source2 protocol: 5

            var jso = {
                tick: frag.tick,
                endtick: frag.endtick,
                maxtick: getMatchBroadcastEndTick(broadcasted_match),
                rtdelay: (nowMs - frag.timestamp) / 1000, // delay of this fragment from real-time, in seconds
                rcvage: (nowMs - getLastReceivedTime(broadcasted_match)) / 1000, // Receive age: how many seconds since relay last received data from game server
                fragment: fragment,
                signup_fragment: match_field_0.signup_fragment,
                tps: match_field_0.tps,
                keyframe_interval: match_field_0.keyframe_interval,
                map: match_field_0.map,
                protocol: match_field_0.protocol
            };

            if (token_redirect)
                jso.token_redirect = token_redirect;

            response.end(JSON.stringify(jso));
            return; // success!
        }

        // not found
        response.writeHead(405, "Fragment not found, please check back soon", { "Cache-Control": CACHE_SHORT });
    }
    else {
        response.writeHead(404, "Broadcast has not started yet", { "Cache-Control": CACHE_SHORT });
    }

    response.end();
}

function postField(request, param, response, broadcasted_match, fragment, field) {
    if (RESERVED_NAMES.indexOf(field) !== -1) {
        respondSimpleError(request.url, response, 405, "Reserved field name");
        return;
    }
    if (parseInt(request.headers['content-length'], 10) > MAX_UPLOAD_BYTES) {
        response.shouldKeepAlive = false; // the unread body makes this connection unusable
        respondSimpleError(request.url, response, 413, "Upload too large");
        return;
    }

    // decide on what exactly the response code is - we have enough info now
    if (field == "start") {
        console.log("Start tick " + param.query.tick + " in fragment " + fragment);
        response.writeHead(200);

        if (broadcasted_match[0] == null)
            broadcasted_match[0] = {};
        if (broadcasted_match[0].signup_fragment > fragment)
            console.log("UNEXPECTED new start fragment " + fragment + " after " + broadcasted_match[0].signup_fragment);

        broadcasted_match[0].signup_fragment = fragment;
        fragment = 0; // keep the start in the fragment 0

        // [PATCH] CLEAR OLD DATA: If this is a new start (fragment 0), clear any old fragments from previous matches on this channel.
        if (Object.keys(broadcasted_match).length > 1) {
            console.log("Clearing old match data for channel (Detected new start)");
            for (var k in broadcasted_match) {
                if (k != "0") delete broadcasted_match[k];
            }
            broadcasted_match.length = 1; // Reset array length
        }
    }
    else {
        if (broadcasted_match[0] == null) {
            console.log("205 - need start fragment");
            response.writeHead(205);
        }
        else {
            if (broadcasted_match[0].start == null) {
                console.log("205 - need start data");
                response.writeHead(205);
            }
            else {
                response.writeHead(200);
            }
        }
        if (broadcasted_match[fragment] == null) {
            //console.log("Creating fragment " + fragment + " in match_broadcast " + path[1]);
            broadcasted_match[fragment] = {};
        }
    }

    // Hold on to this record: a new start can clear the channel while this upload is still in flight
    var fragmentRec = broadcasted_match[fragment];

    for (var q in param.query) {
        // blobs only ever come from the request body
        if (RESERVED_NAMES.indexOf(q) !== -1 || q == 'start' || q == 'full' || q == 'delta') continue;
        var v = param.query[q], n = parseInt(v);
        fragmentRec[q] = (v == n ? n : v);
    }

    // Keep a rolling window so a very long broadcast can't fill the memory (fragment 0 also holds the start data)
    if (field != "start" && fragment - MAX_FRAGMENTS > 0)
        delete broadcasted_match[fragment - MAX_FRAGMENTS];

    var body = [], receivedBytes = 0;
    request.on('data', function (data) {
        receivedBytes += data.length;
        if (receivedBytes > MAX_UPLOAD_BYTES) { // chunked uploads don't announce their size
            console.log("Dropping oversized upload to " + request.url);
            body = [];
            request.destroy();
            return;
        }
        body.push(data);
    });
    request.on('end', function () {
        var totalBuffer = Buffer.concat(body);
        if (field == "start")
            console.log("Received [" + fragment + "]." + field + ", " + totalBuffer.length + " bytes in " + body.length + " pieces");
        var originCdnDelay = request.headers['x-origin-delay'];
        if (originCdnDelay && parseInt(originCdnDelay) > 0) {	// CDN delay must match for both fragments, overwrite is ok
            fragmentRec.cdndelay = parseInt(originCdnDelay);
        }

        // Publish the data uncompressed right away and swap in the compressed copy when it is ready.
        // Otherwise a fragment posted straight after the start data is told to resend the start (205), which clears the match.
        delete fragmentRec[field + "_ungzlen"];
        fragmentRec[field] = totalBuffer;
        fragmentRec.timestamp = Date.now(); // ready for ingestion by CDN (provided "originCdnDelay" is satisfied)
        response.end();

        zlib.gzip(totalBuffer, function (error, compressedBlob) {
            // [PATCH] SAFETY CHECK: If this field was uploaded again while we were zipping, keep the newer data.
            if (fragmentRec[field] !== totalBuffer) return;

            if (error) {
                console.log("Cannot gzip " + totalBuffer.length + " bytes: " + error);
            }
            else {
                //console.log(fragment + "/" + field + " " + totalBuffer.length + " bytes, compressed " + compressedBlob.length + " to " + ( 100 * compressedBlob.length / totalBuffer.length ).toFixed(1) + "%" );
                fragmentRec[field + "_ungzlen"] = totalBuffer.length;
                fragmentRec[field] = compressedBlob;
            }
        });
    });
}

function serveBlob(request, response, fragmentRec, field) {
    var blob = fragmentRec[field];
    var ungzipped_length = fragmentRec[field + "_ungzlen"];

    // Validate that any injected CDN delay has elapsed
    if (!checkFragmentCdnDelayElapsed(fragmentRec)) {
        blob = null; // refuse to serve the blob due to artificial CDN delay
    }

    if (blob == null) {
        respondSimpleError(request.url, response, 404, "Field not found");
    }
    else {
        // we have data to serve
        if (Buffer.isBuffer(blob)) {
            // https://www.w3.org/Protocols/rfc2616/rfc2616-sec14.html#sec14.11
            var headers = { 'Content-Type': 'application/octet-stream', 'Cache-Control': field == 'start' ? CACHE_START : CACHE_FRAGMENT };

            if (ungzipped_length) {
                headers['Content-Encoding'] = 'gzip';
            }
            response.writeHead(200, headers);
            response.end(blob);
        }
        else {
            console.log("Unexpected Field type " + typeof (blob)); // we only serve strings
            respondSimpleError(request.url, response, 404, "Unexpected field type " + typeof (blob));
        }
    }
}

function getStart(request, response, broadcasted_match, fragment, field) {
    if (broadcasted_match[0] == null || broadcasted_match[0].signup_fragment != fragment) {
        respondSimpleError(request.url, response, 404, "Invalid or expired start fragment, please re-sync");
    }
    else {
        // always take start data from the 0th fragment
        serveBlob(request, response, broadcasted_match[0], field);
    }
}

function getField(request, response, broadcasted_match, fragment, field) {
    serveBlob(request, response, broadcasted_match[fragment], field);
}

function getFragmentMetadata(response, broadcasted_match, fragment) {
    var res = {};
    for (var field in broadcasted_match[fragment]) {
        var f = broadcasted_match[fragment][field];
        if (typeof (f) == 'number') res[field] = f;
        else if (Buffer.isBuffer(f)) res[field] = f.length;
    }
    response.writeHead(200, { "Content-Type": "application/json", "Cache-Control": CACHE_SHORT });
    response.end(JSON.stringify(res));
}

function processRequestUnprotected(request, response) {
    // https://nodejs.org/api/http.html#http_class_http_incomingmessage
    var uri = decodeURI(request.url);

    var queryStart = request.url.indexOf('?');
    var pathname = queryStart < 0 ? request.url : request.url.slice(0, queryStart);
    var param = { query: querystring.parse(queryStart < 0 ? '' : request.url.slice(queryStart + 1)) };
    var path = decodeURI(pathname).split("/");
    path.shift(); // the first element is always empty, because the path starts with /
    response.httpVersion = '1.0';

    var prime = path.shift();

    // Public page that lists the live matches
    if (prime == null || prime == '' || prime == 'index.html') {
        var page = fs.readFileSync(PUBLIC_PAGE_FILE);
        response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'public, max-age=60' });
        response.end(page);
        return;
    }
    if (prime == 'matches.json') {
        response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=2' });
        response.end(JSON.stringify({ matches: getLiveMatches() }));
        return;
    }

    // [FEATURE] STATS DASHBOARD
    if (prime == 'stats') {
        response.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': CACHE_NEVER });

        // Compute uptime
        var nowMs = Date.now();
        var uptime = Math.floor((nowMs - stats.started) / 1000);
        var uptimeStr = Math.floor(uptime / 3600) + 'h ' + Math.floor((uptime % 3600) / 60) + 'm ' + (uptime % 60) + 's';

        // Compute live viewers (seen in last 45 seconds)
        var liveCount = refreshLiveViewers();

        var errTotal = stats.err.reduce(function (a, b) { return a + (b || 0); }, 0);

        var css = 'body{font-family:sans-serif;background:#111;color:#eee;padding:20px;margin:0;}' +
            'h1{color:#4CAF50;margin-bottom:4px;}h2{color:#aaa;margin-top:24px;}' +
            'table{width:100%;border-collapse:collapse;margin-top:8px;}' +
            'th,td{padding:10px 14px;border:1px solid #333;text-align:left;}' +
            'th{background:#222;color:#4CAF50;}' +
            '.big{font-size:2.5em;font-weight:bold;color:#4CAF50;}' +
            '.peak{font-size:1.1em;color:#ff9800;}';

        var html = '<html><head><meta charset="UTF-8"><title>CSTV+ Stats</title>' +
            '<link rel="icon" type="image/png" href="https://iili.io/qoaQTnp.png">' +
            '<meta http-equiv="refresh" content="5">' +
            '<style>' + css + '</style></head><body>';

        html += '<h1>📡 CSTV+ Relay Status</h1>';
        html += '<p><a href="/" style="color:#4CAF50">Live matches</a></p>';
        html += '<p style="color:#666;font-size:0.85em">Auto-refreshes every 5s &nbsp;|&nbsp; Server time (IST): ' +
            new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', hour12: true }) + '</p>';

        // Live viewers box
        html += '<h2>👁 Live Viewers Right Now</h2>';
        html += '<div class="big">' + liveCount + ' viewers</div>';
        html += '<div class="peak">🏆 Peak: ' + stats.peakViewers + ' viewers';
        if (stats.peakTime) html += ' &nbsp;at&nbsp; ' + stats.peakTime;
        html += '</div>';

        // General stats
        html += '<h2>📊 Server Stats</h2>';
        html += '<table><tr><th>Metric</th><th>Value</th></tr>';
        html += '<tr><td>Uptime</td><td>' + uptimeStr + '</td></tr>';
        html += '<tr><td>Memory Used</td><td>' + Math.round(process.memoryUsage().rss / 1048576) + ' MB</td></tr>';
        html += '<tr><td>Match Data</td><td>' + Math.round(match_data_bytes / 1048576) + ' of ' + Math.round(MAX_MEMORY_BYTES / 1048576) + ' MB</td></tr>';
        html += '<tr><td>Total Requests</td><td>' + stats.requests + '</td></tr>';
        html += '<tr><td>Total Syncs</td><td>' + stats.sync + '</td></tr>';
        html += '<tr><td>New Matches Started</td><td>' + stats.new_match_broadcasts + '</td></tr>';
        html += '<tr><td>Errors</td><td>' + errTotal + '</td></tr>';
        html += '</table>';

        // Active channels with live viewer count per channel
        html += '<h2>Channels</h2>';
        html += '<table><tr><th>Channel</th><th>Status</th><th>Map</th><th>Live Viewers</th><th>Fragments</th><th>Latest Tick</th><th>Watch (CS2 console)</th></tr>';
        var channels = (getAllowedChannels() || []).map(String);
        for (var active in match_broadcasts) {
            if (channels.indexOf(active) === -1) channels.push(active);
        }
        var viewersByChannel = countViewersByChannel();
        var baseUrl = (request.headers['x-forwarded-proto'] == 'https' ? 'https' : 'http') + '://' + (request.headers.host || 'localhost:' + port);
        channels.forEach(function (k) {
            var match = match_broadcasts[k] || [];
            var isLive = isChannelLive(match);
            var newest = match[match.length - 1];
            var chanViewers = viewersByChannel[k] || 0;
            html += '<tr><td>' + escapeHtml(k) + '</td>' +
                '<td style="color:' + (isLive ? '#4CAF50' : '#666') + ';font-weight:bold">' + (isLive ? 'LIVE' : 'OFFLINE') + '</td>' +
                '<td>' + escapeHtml(match[0] && match[0].map || '-') + '</td>' +
                '<td style="color:' + (chanViewers > 0 ? '#4CAF50' : '#666') + ';font-weight:bold">' + chanViewers + '</td>' +
                '<td>' + match.length + '</td>' +
                '<td>' + escapeHtml(newest && newest.tick || '-') + '</td>' +
                '<td><code>playcast "' + escapeHtml(baseUrl + '/' + encodeURI(k)) + '"</code></td></tr>';
        });
        if (channels.length == 0) html += '<tr><td colspan="7" style="color:#666">No channels</td></tr>';
        html += '</table>';

        html += '</body></html>';
        response.end(html);
        return;
    }

    var isPost;
    if (request.method == 'POST') {
        isPost = true;
        if (!isUploadAuthorized(request)) {
            if (Date.now() - lastRejectedUploadLog > 10000) { // don't let rejected uploads flood the log
                lastRejectedUploadLog = Date.now();
                console.log("Rejected upload to channel " + JSON.stringify(prime) + ": wrong or missing password (tv_broadcast_origin_auth)");
            }
            respondSimpleError(uri, response, 403, "Wrong or missing upload password");
            return;
        }
    }
    else if (request.method == 'GET') {
        isPost = false;
        // TODO: if you use this reference script in production (which you should not), make sure you check "originAuth" header - it must match your CDN authorization setting!
        // if ( !verify request.headers['x-origin-auth'] equals "SuPeRsEcUrE_CDN_AuTh" ) {
        // 	respondSimpleError(uri, response, 403, "Not Authorized");
        // 	return;
        // }
    }
    else {
        respondSimpleError(uri, response, 404, "Only POST or GET in this API");
        return;
    }

    var broadcasted_match = match_broadcasts[prime];
    if (broadcasted_match == null) {
        // the match_broadcast does not exist
        if (isPost) {
            // [PATCH] WHITELIST: Read allowed channels from channels.json (hot-reload, no restart needed).
            // To add a channel: edit channels.json and add the name. Changes take effect immediately.
            var allowed = getAllowedChannels();
            if (allowed !== null && allowed.indexOf(prime) === -1) {
                console.log("Rejected unauthorized channel creation attempt: '" + prime + "'");
                respondSimpleError(uri, response, 403, "Channel '" + prime + "' is not allowed. Add it to channels.json");
                return;
            }
            console.log("Creating match_broadcast '" + prime + "'");
            token_redirect_for_example = prime; // TODO: implement your own logic here or somewhere else that decides which token_redirect to use for unified playcast URL/CDN/etc.
            match_broadcasts[prime] = broadcasted_match = [];
            stats.new_match_broadcasts++;
        }
        else {
            if (prime == 'sync') {
                // TODO: implement your own logic here or somewhere else that decides which token_redirect to use for unified playcast URL/CDN/etc.
                // This reference implementation (which you should not use in production) will try to redirect to whatever "token_redirect_for_example"
                if (token_redirect_for_example && match_broadcasts[token_redirect_for_example]) {
                    respondMatchBroadcastSync(param, response, match_broadcasts[token_redirect_for_example], token_redirect_for_example);
                    stats.sync++;
                    // [FEATURE] LIVE VIEWERS: record this IP as active
                    recordViewer(request, token_redirect_for_example);
                }
                else {
                    respondSimpleError(uri, response, 404, "match_broadcast " + prime + " not found and no valid token_redirect");
                    stats.err[0]++;
                }
            }
            else {
                // GET requests cannot create new match_broadcasts in this reference implementation
                respondSimpleError(uri, response, 404, "match_broadcast " + prime + " not found"); // invalid match_broadcast
                stats.err[0]++;
            }
            return;
        }
    }

    if (isPost) channel_activity[prime] = Date.now();

    var requestFragmentOrKey = path.shift();
    if (requestFragmentOrKey == null || requestFragmentOrKey == '') {
        if (isPost) {
            respondSimpleError(uri, response, 405, "Invalid POST: no fragment or field");
            stats.err[1]++;
        }
        else {
            respondSimpleError(uri, response, 401, "Unauthorized");
        }
        return;
    }

    // [PATCH] Handle CS2 Session Token (s<server>t<tick>)
    // CS2 sends /streamA/s1t12345/0/start
    // We want to skip 's1t12345' and use 'streamA' as the match key.
    if (requestFragmentOrKey.match(/^s\d+t\d+$/)) {
        requestFragmentOrKey = path.shift() || '';
    }

    stats.requests++;

    var fragment = parseInt(requestFragmentOrKey);

    if (!/^\d+$/.test(requestFragmentOrKey) || fragment > MAX_FRAGMENT_INDEX) {
        if (requestFragmentOrKey == "sync") {
            //setTimeout(() => {
            respondMatchBroadcastSync(param, response, broadcasted_match);
            stats.sync++;
            // [FEATURE] LIVE VIEWERS: record this IP as active
            recordViewer(request, prime);
        }
        else {
            respondSimpleError(uri, response, 405, "Fragment is not an int or sync");
            stats.err[2]++;
        }
        return;
    }

    var field = path.shift();
    if (isPost) {
        stats.post_field++;
        if (field != null) {
            postField(request, param, response, broadcasted_match, fragment, field);
        }
        else {
            respondSimpleError(uri, response, 405, "Cannot post fragment without field name");
            stats.err[3]++;
        }
    }
    else {
        if (field == 'start') {
            getStart(request, response, broadcasted_match, fragment, field);
            stats.get_start++;
        }
        else if (broadcasted_match[fragment] == null) {
            stats.err[4]++;
            respondSimpleError(uri, response, 404, "Fragment " + fragment + " not found");
        }
        else if (field == null || field == '') {
            getFragmentMetadata(response, broadcasted_match, fragment);
            stats.get_frag_meta++;
        }
        else {
            getField(request, response, broadcasted_match, fragment, field);
            recordViewer(request, prime); // clients keep fetching fragments after their initial sync
            stats.get_field++;
        }
    }
}

function processRequest(request, response) {
    try {
        processRequestUnprotected(request, response);
    }
    catch (err) {
        console.log((new Date).toUTCString() + " Exception when processing request " + request.url);
        console.log(err);
        console.log(err.stack);
        // always answer, otherwise the client hangs until it times out
        if (!response.headersSent)
            respondSimpleError(request.url, response, err instanceof URIError ? 400 : 500, "Could not process request");
        else
            response.end();
    }
}

// Every match lives in this process's memory, so exiting would cut off all channels because of one bad request.
// Log unexpected errors and keep serving instead.
process.on('uncaughtException', function (err) {
    console.log((new Date).toUTCString() + " Unexpected error, still running: " + (err && err.stack || err));
});
process.on('unhandledRejection', function (err) {
    console.log((new Date).toUTCString() + " Unexpected rejection, still running: " + (err && err.stack || err));
});
// A closed terminal or log pipe must not take the relay down
process.stdout.on('error', function () { });
process.stderr.on('error', function () { });

var newServer = http.createServer(processRequest);
newServer.requestTimeout = 60000;     // give up on uploads that stall
newServer.keepAliveTimeout = 30000;   // fragments arrive every ~3s, so let clients reuse their connection
newServer.setTimeout(120000);         // drop connections that went silent
newServer.on('error', function (err) {
    console.log((new Date()).toUTCString() + " Server error on port " + port + ": " + err.message);
    if (!newServer.listening) process.exit(1);
});
newServer.listen(port, function () {
    console.log((new Date()).toUTCString() + " Started in " + __dirname + " on port " + port + ", upload password " + (UPLOAD_PASSWORD ? "on" : "off"));
});
