"use strict";
// Run with: node --test
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');

const SERVER = process.env.RELAY_FILE || path.join(__dirname, '..', 'server.js');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function freePort() {
    return new Promise(resolve => {
        const s = net.createServer().listen(0, () => {
            const { port } = s.address();
            s.close(() => resolve(port));
        });
    });
}

// Starts a relay from a temporary copy, so tests can edit channels.json freely
async function startRelay(t, env = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cstv-'));
    fs.copyFileSync(SERVER, path.join(dir, 'server.js'));
    fs.writeFileSync(path.join(dir, 'channels.json'), '{"allowed":["streamA","streamB"]}');
    const port = await freePort();
    const child = spawn(process.execPath, [path.join(dir, 'server.js')], { env: { ...process.env, ...env, PORT: String(port) } });
    const agent = new http.Agent({ keepAlive: true, maxSockets: 100 });
    const relay = { dir, port, child, log: '' };
    child.stdout.on('data', d => relay.log += d);
    child.stderr.on('data', d => relay.log += d);
    t.after(async () => {
        agent.destroy();
        if (child.exitCode === null) {
            child.kill();
            await new Promise(resolve => child.on('exit', resolve));
        }
        fs.rmSync(dir, { recursive: true, force: true });
    });
    relay.request = (method, url, body, headers = {}) => new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port, method, path: url, headers, agent, timeout: 10000 }, res => {
            const chunks = [];
            res.on('data', c => chunks.push(c));
            res.on('error', reject);
            res.on('end', () => {
                const raw = Buffer.concat(chunks);
                resolve({ code: res.statusCode, body: res.headers['content-encoding'] === 'gzip' ? zlib.gunzipSync(raw) : raw });
            });
        });
        req.on('timeout', () => req.destroy(new Error('no response to ' + url)));
        req.on('error', reject);
        req.end(body);
    });
    relay.get = (url, headers) => relay.request('GET', url, undefined, headers);
    relay.post = (url, body, headers) => relay.request('POST', url, body, headers);
    relay.start = (channel, fragment) =>
        relay.post(`/${channel}/s1t1/${fragment}/start?tick=1&tps=64&map=de_dust2&keyframe_interval=3&protocol=5`, 'START');
    relay.fragment = async (channel, i) => {
        const a = await relay.post(`/${channel}/s1t1/${i}/full?tick=${i * 192}`, 'full' + i);
        const b = await relay.post(`/${channel}/s1t1/${i}/delta?endtick=${i * 192 + 192}`, 'delta' + i);
        return [a.code, b.code];
    };
    for (let i = 0; i < 100 && !relay.log.includes('Started'); i++) await sleep(50);
    assert.match(relay.log, /Started/);
    return relay;
}

test('serves a broadcast', async t => {
    const r = await startRelay(t);
    assert.equal((await r.post('/streamA/0/full?tick=1', 'x')).code, 205);
    assert.equal((await r.start('streamA', 2)).code, 200);
    for (let i = 2; i < 14; i++) assert.deepEqual(await r.fragment('streamA', i), [200, 200]);
    const sync = JSON.parse((await r.get('/streamA/sync')).body);
    assert.equal(sync.fragment, 8);
    assert.equal(sync.signup_fragment, 2);
    assert.equal(sync.map, 'de_dust2');
    assert.equal(JSON.parse((await r.get('/streamA/sync?fragment=5')).body).fragment, 5);
    assert.equal(JSON.parse((await r.get('/sync')).body).token_redirect, 'streamA');
    assert.equal(String((await r.get('/streamA/2/start')).body), 'START');
    assert.equal(String((await r.get('/streamA/8/delta')).body), 'delta8');
    const stats = String((await r.get('/stats')).body);
    assert.match(stats, /class="big">1 viewers/);
    assert.match(stats, />LIVE</);
});

test('accepts fragments immediately after a large start upload', async t => {
    const r = await startRelay(t);
    const big = require('node:crypto').randomBytes(8 * 1024 * 1024);
    assert.equal((await r.post('/streamA/1/start?tick=1', big)).code, 200);
    assert.equal((await r.post('/streamA/1/full?tick=1', 'x')).code, 200);
    assert.ok((await r.get('/streamA/1/start')).body.equals(big));
});

test('survives a new start and disconnects during uploads', async t => {
    const r = await startRelay(t);
    await r.start('streamA', 1);
    const open = () => {
        const s = net.connect(r.port, '127.0.0.1');
        s.on('error', () => { });
        s.write('POST /streamA/2/full?tick=1 HTTP/1.1\r\nHost: x\r\nX-Origin-Delay: 1\r\nContent-Length: 4\r\n\r\nab');
        return s;
    };
    const finishing = open(), aborted = open();
    await sleep(150);
    await r.start('streamA', 5);
    finishing.write('cd');
    aborted.destroy();
    await sleep(150);
    finishing.destroy();
    assert.equal((await r.get('/stats')).code, 200);
});

test('answers malformed and hostile requests', async t => {
    const r = await startRelay(t);
    await r.start('streamA', 1);
    for (const [method, url, code] of [
        ['GET', '/%E0%A4%A', 400], ['GET', '/', 401], ['GET', '/nope/sync', 404], ['PUT', '/streamA/1/full', 404],
        ['GET', '/constructor/sync', 404], ['POST', '/__proto__/0/start', 403], ['POST', '/nope/0/start', 403],
        ['POST', '/%E2%82%AC/0/start', 403], ['POST', '/streamA/-1/full', 405], ['POST', '/streamA/1e3/full', 405],
        ['POST', '/streamA/4294967290/full', 405], ['POST', '/streamA/s1t1', 405], ['POST', '/streamA/1/timestamp', 405],
        ['GET', '/streamA/sync?fragment=abc', 405],
    ]) assert.equal((await r.request(method, url, method === 'GET' ? undefined : 'x')).code, code, method + ' ' + url);
    await r.post('/streamA/2/full?tick=%3Cscript%3E&full=1&timestamp=1', 'x');
    assert.equal(String((await r.get('/streamA/2/full')).body), 'x');
    assert.ok(!String((await r.get('/stats')).body).includes('<script>'));
    await r.post('/streamB/0/start', 'x');
    await r.post('/streamB/1/full', 'x', { 'x-origin-delay': '60000' });
    assert.equal((await r.get('/streamB/1/full')).code, 404);
});

test('rejects oversized uploads and keeps running', async t => {
    const r = await startRelay(t, { MAX_UPLOAD_MB: '1' });
    const big = Buffer.alloc(3 * 1024 * 1024);
    // depending on timing the client sees the 413 or the closed connection
    await r.post('/streamA/0/start', big).then(x => assert.equal(x.code, 413), () => { });
    await assert.rejects(r.post('/streamA/0/start', big, { 'transfer-encoding': 'chunked' }));
    assert.equal((await r.start('streamA', 0)).code, 200);
});

test('keeps only the newest fragments and frees idle channels', async t => {
    const r = await startRelay(t, { MAX_FRAGMENTS: '10', CHANNEL_IDLE_MINUTES: '0.02' });
    await r.start('streamA', 1);
    for (let i = 1; i <= 30; i++) await r.fragment('streamA', i);
    assert.equal((await r.get('/streamA/20/full')).code, 404);
    assert.equal((await r.get('/streamA/21/full')).code, 200);
    assert.equal((await r.get('/streamA/1/start')).code, 200);
    await sleep(7000);
    assert.equal((await r.get('/streamA/sync')).code, 404);
    // the game server is asked for the start data again and the broadcast recovers
    assert.equal((await r.post('/streamA/31/full', 'x')).code, 205);
    assert.equal((await r.start('streamA', 32)).code, 200);
    assert.deepEqual(await r.fragment('streamA', 32), [200, 200]);
});

test('keeps the whitelist while channels.json is broken', async t => {
    const r = await startRelay(t);
    const file = path.join(r.dir, 'channels.json');
    fs.writeFileSync(file, '{"allowed": ["strea');
    assert.equal((await r.start('nope', 0)).code, 403);
    assert.equal((await r.start('streamA', 0)).code, 200);
    fs.writeFileSync(file, '{"allowed":["nope"]}');
    assert.equal((await r.start('nope', 0)).code, 200);
});

test('reports a port that is already in use', async t => {
    const r = await startRelay(t);
    const second = spawn(process.execPath, [path.join(r.dir, 'server.js')], { env: { ...process.env, PORT: String(r.port) } });
    let log = '';
    second.stdout.on('data', d => log += d);
    assert.equal(await new Promise(resolve => second.on('close', resolve)), 1);
    assert.match(log, /in use/);
});

test('stays consistent with many viewers and repeated match restarts', async t => {
    const r = await startRelay(t);
    let running = true, served = 0;
    const viewers = Array.from({ length: 60 }, async (_, id) => {
        const headers = { 'x-forwarded-for': '10.0.0.' + id };
        while (running) {
            const channel = id % 2 ? 'streamA' : 'streamB';
            const sync = await r.get(`/${channel}/sync`, headers);
            if (sync.code !== 200) { await sleep(5); continue; }
            const { fragment } = JSON.parse(sync.body);
            const full = await r.get(`/${channel}/${fragment}/full`, headers);
            if (full.code === 200) { assert.equal(String(full.body), 'full' + fragment); served++; }
        }
    });
    await Promise.all(['streamA', 'streamB'].map(async channel => {
        for (let match = 0; match < 10; match++) {
            assert.equal((await r.start(channel, 1)).code, 200);
            for (let i = 1; i <= 60; i++) assert.deepEqual(await r.fragment(channel, i), [200, 200]);
        }
    }));
    running = false;
    await Promise.all(viewers);
    assert.ok(served > 100, 'served ' + served);
    assert.match(String((await r.get('/stats')).body), /class="big">60 viewers/);
    assert.doesNotMatch(r.log, /Unexpected|Exception/);
    t.diagnostic(served + ' fragments served');
});
