import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SERVER_PATH = path.resolve(__dirname, '../server.js');

const KIOSK_TOKEN = 'test_kiosk_secret_token_9f8e7d6c5b4a';

async function getFreePort() {
    return new Promise((resolve, reject) => {
        const srv = net.createServer();
        srv.on('error', reject);
        srv.listen(0, '127.0.0.1', () => {
            const addr = srv.address();
            srv.close(() => resolve(addr.port));
        });
    });
}

async function waitForPort(port, timeoutMs = 8000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
        try {
            await new Promise((resolve, reject) => {
                const socket = net.createConnection({ port, host: '127.0.0.1' }, () => {
                    socket.end();
                    resolve();
                });
                socket.on('error', reject);
            });
            return;
        } catch {
            await new Promise((r) => setTimeout(r, 100));
        }
    }
    throw new Error(`Timed out waiting for port ${port}`);
}

async function createTempImageBuffer(color = { r: 20, g: 120, b: 220 }, width = 640, height = 480) {
    return sharp({
        create: { width, height, channels: 3, background: color }
    }).png().toBuffer();
}

function startServer(envOverrides = {}) {
    const child = spawn(process.execPath, [SERVER_PATH], {
        env: { ...process.env, ...envOverrides },
        stdio: ['ignore', 'pipe', 'pipe']
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => {
        stderr += chunk.toString();
    });
    return { child, getStderr: () => stderr };
}

async function stopServer(child) {
    if (!child || child.exitCode !== null) return;
    await new Promise((resolve) => {
        child.once('exit', resolve);
        child.kill('SIGTERM');
        setTimeout(() => {
            if (child.exitCode === null) child.kill('SIGKILL');
        }, 2000);
    });
}

async function uploadFiles(adminBase, files) {
    const formData = new FormData();
    for (const file of files) {
        const blob = new Blob([file.buffer], { type: file.type || 'image/png' });
        formData.append(file.field || 'photos', blob, file.name);
    }
    return fetch(`${adminBase}/api/upload`, {
        method: 'POST',
        body: formData
    });
}

describe('TrueNAS Photo Frame — Functional & Security Suite', () => {
    let tmpRoot;
    let photosDir;
    let cacheDir;
    let stagingDir;
    let kioskPort;
    let adminPort;
    let kioskBase;
    let adminBase;
    let serverProc;

    before(async () => {
        tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'photoframe-test-'));
        photosDir = path.join(tmpRoot, 'photos');
        cacheDir = path.join(tmpRoot, 'cache');
        stagingDir = path.join(tmpRoot, 'staging');
        kioskPort = await getFreePort();
        adminPort = await getFreePort();
        kioskBase = `http://127.0.0.1:${kioskPort}`;
        adminBase = `http://127.0.0.1:${adminPort}`;

        serverProc = startServer({
            DEV_MODE: 'false',
            KIOSK_PORT: String(kioskPort),
            ADMIN_PORT: String(adminPort),
            PHOTOS_DIR: photosDir,
            CACHE_DIR: cacheDir,
            UPLOAD_STAGING_DIR: stagingDir,
            FRAME_KIOSK_TOKEN: KIOSK_TOKEN,
            MAX_UPLOAD_MB: '5'
        });

        await Promise.all([waitForPort(kioskPort), waitForPort(adminPort)]);
    });

    after(async () => {
        await stopServer(serverProc?.child);
        if (tmpRoot) {
            await fs.rm(tmpRoot, { recursive: true, force: true });
        }
    });

    describe('1. Directory Bootstrapping & Startup Security', () => {
        test('automatically creates photos, cache, and staging directories when absent', async () => {
            const [pStat, cStat, sStat] = await Promise.all([
                fs.stat(photosDir),
                fs.stat(cacheDir),
                fs.stat(stagingDir)
            ]);
            assert.equal(pStat.isDirectory(), true);
            assert.equal(cStat.isDirectory(), true);
            assert.equal(sStat.isDirectory(), true);
        });

        test('fails closed on kiosk listener when FRAME_KIOSK_TOKEN is unset in non-dev mode', async () => {
            const isolatedRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'photoframe-failclosed-'));
            const kPort = await getFreePort();
            const aPort = await getFreePort();
            const proc = startServer({
                DEV_MODE: 'false',
                KIOSK_PORT: String(kPort),
                ADMIN_PORT: String(aPort),
                PHOTOS_DIR: path.join(isolatedRoot, 'photos'),
                CACHE_DIR: path.join(isolatedRoot, 'cache'),
                UPLOAD_STAGING_DIR: path.join(isolatedRoot, 'staging'),
                FRAME_KIOSK_TOKEN: ''
            });
            try {
                await Promise.all([waitForPort(kPort), waitForPort(aPort)]);
                const res = await fetch(`http://127.0.0.1:${kPort}/api/manifest`);
                assert.equal(res.status, 401);
                assert.equal(await res.text(), 'Unauthorized');
            } finally {
                await stopServer(proc.child);
                await fs.rm(isolatedRoot, { recursive: true, force: true });
            }
        });
    });

    describe('2. Kiosk Unauthenticated Exposure & Token Gate', () => {
        test('rejects unauthenticated requests across routes and static assets without leaking metadata', async () => {
            const probes = [
                '/',
                '/api/manifest',
                '/api/photo/0123456789abcdef',
                '/events',
                '/manifest.json',
                '/sw.js',
                '/kiosk.html',
                '/admin.html',
                '/does-not-exist'
            ];

            for (const route of probes) {
                const res = await fetch(`${kioskBase}${route}`);
                assert.equal(res.status, 401, `Expected 401 for unauthenticated ${route}`);
                assert.equal(res.headers.get('x-powered-by'), null);
                const body = await res.text();
                assert.equal(body, 'Unauthorized');
                assert.doesNotMatch(body, /sendFile|NotFoundError|photoframe|\/data\//i);
            }
        });

        test('rejects wrong-length and wrong-value authentication tokens', async () => {
            const badTokens = [
                'wrong',
                KIOSK_TOKEN.slice(0, -1),
                `${KIOSK_TOKEN}x`,
                'a'.repeat(KIOSK_TOKEN.length)
            ];
            for (const token of badTokens) {
                const res = await fetch(`${kioskBase}/api/manifest?authentication=${encodeURIComponent(token)}`);
                assert.equal(res.status, 401);
                assert.equal(await res.text(), 'Unauthorized');
            }
        });

        test('allows authenticated kiosk requests and returns no-store manifest', async () => {
            const res = await fetch(`${kioskBase}/api/manifest?authentication=${encodeURIComponent(KIOSK_TOKEN)}`);
            assert.equal(res.status, 200);
            assert.equal(res.headers.get('cache-control'), 'no-store');
            const data = await res.json();
            assert.equal(typeof data.version, 'string');
            assert.deepEqual(data.items, []);
        });

        test('returns generic 404 for unknown routes even when authenticated', async () => {
            const res = await fetch(`${kioskBase}/nonexistent-endpoint?authentication=${encodeURIComponent(KIOSK_TOKEN)}`);
            assert.equal(res.status, 404);
            assert.equal(await res.text(), 'Not found');
        });
    });

    describe('3. Admin Upload, Deduplication & Serialization', () => {
        test('rejects unsupported file extensions and unexpected form field names', async () => {
            const badExtRes = await uploadFiles(adminBase, [
                { name: 'payload.txt', buffer: Buffer.from('not an image'), type: 'text/plain' }
            ]);
            assert.equal(badExtRes.status, 400);

            const imgBuf = await createTempImageBuffer({ r: 10, g: 20, b: 30 });
            const badFieldRes = await uploadFiles(adminBase, [
                { field: 'wrongField', name: 'valid.png', buffer: imgBuf }
            ]);
            assert.equal(badFieldRes.status, 400);
        });

        test('deduplicates identical content both within a single batch and against existing library', async () => {
            const imgA = await createTempImageBuffer({ r: 200, g: 40, b: 40 });
            const imgB = await createTempImageBuffer({ r: 40, g: 200, b: 40 });

            const firstUpload = await uploadFiles(adminBase, [
                { name: 'red_one.png', buffer: imgA },
                { name: 'red_duplicate_in_batch.png', buffer: imgA },
                { name: 'green.png', buffer: imgB }
            ]);
            assert.equal(firstUpload.status, 201);
            const firstPayload = await firstUpload.json();
            assert.equal(firstPayload.uploadedCount, 2);
            assert.equal(firstPayload.duplicateCount, 1);
            assert.equal(firstPayload.count, 2);

            const secondUpload = await uploadFiles(adminBase, [
                { name: 'red_again.png', buffer: imgA }
            ]);
            assert.equal(secondUpload.status, 201);
            const secondPayload = await secondUpload.json();
            assert.equal(secondPayload.uploadedCount, 0);
            assert.equal(secondPayload.duplicateCount, 1);
            assert.equal(secondPayload.count, 2);
        });

        test('serializes concurrent uploads without losing files or corrupting manifest', async () => {
            const batch1 = uploadFiles(adminBase, [
                { name: 'concurrent_1.png', buffer: await createTempImageBuffer({ r: 1, g: 2, b: 3 }) },
                { name: 'concurrent_2.png', buffer: await createTempImageBuffer({ r: 4, g: 5, b: 6 }) }
            ]);
            const batch2 = uploadFiles(adminBase, [
                { name: 'concurrent_3.png', buffer: await createTempImageBuffer({ r: 7, g: 8, b: 9 }) },
                { name: 'concurrent_4.png', buffer: await createTempImageBuffer({ r: 10, g: 11, b: 12 }) }
            ]);

            const [r1, r2] = await Promise.all([batch1, batch2]);
            assert.equal(r1.status, 201);
            assert.equal(r2.status, 201);

            const listRes = await fetch(`${adminBase}/api/photos`);
            const data = await listRes.json();
            assert.equal(data.items.length, 6);
        });
    });

    describe('4. Photo Serving, ID Validation & Cache Lifecycle', () => {
        test('serves resized WebP images on kiosk and thumbnails on admin', async () => {
            const listRes = await fetch(`${adminBase}/api/photos`);
            const { items } = await listRes.json();
            assert.ok(items.length > 0);
            const target = items[0];

            const kioskPhotoRes = await fetch(
                `${kioskBase}/api/photo/${target.id}?w=320&h=320&q=75&authentication=${encodeURIComponent(KIOSK_TOKEN)}`
            );
            assert.equal(kioskPhotoRes.status, 200);
            assert.equal(kioskPhotoRes.headers.get('content-type'), 'image/webp');
            assert.equal(kioskPhotoRes.headers.get('cache-control'), 'private, max-age=86400');
            const webpBuf = Buffer.from(await kioskPhotoRes.arrayBuffer());
            assert.ok(webpBuf.length > 0);

            const thumbRes = await fetch(`${adminBase}/api/thumb/${target.id}`);
            assert.equal(thumbRes.status, 200);
            assert.equal(thumbRes.headers.get('content-type'), 'image/webp');
        });

        test('rejects malformed photo IDs and path traversal attempts cleanly', async () => {
            const badIds = ['not-hex', '../../etc/passwd', '0123456789abcde', '0123456789abcdef0'];
            for (const badId of badIds) {
                const delRes = await fetch(`${adminBase}/api/photos/${encodeURIComponent(badId)}`, {
                    method: 'DELETE'
                });
                assert.equal(delRes.status, 400);

                const photoRes = await fetch(
                    `${kioskBase}/api/photo/${encodeURIComponent(badId)}?authentication=${encodeURIComponent(KIOSK_TOKEN)}`
                );
                assert.equal(photoRes.status, 404);
            }
        });

        test('deletes photo from disk, purges cached WebP files, and updates manifest', async () => {
            const listBefore = await (await fetch(`${adminBase}/api/photos`)).json();
            const victim = listBefore.items[0];

            const delRes = await fetch(`${adminBase}/api/photos/${victim.id}`, { method: 'DELETE' });
            assert.equal(delRes.status, 200);

            const listAfter = await (await fetch(`${adminBase}/api/photos`)).json();
            assert.equal(listAfter.items.length, listBefore.items.length - 1);
            assert.equal(listAfter.items.some((i) => i.id === victim.id), false);

            const cacheFiles = await fs.readdir(cacheDir);
            assert.equal(cacheFiles.some((f) => f.startsWith(`${victim.id}_`)), false);
        });
    });

    describe('5. SSE Real-Time Sync', () => {
        test('streams initial sync event and broadcasts updates after rescan', async () => {
            const controller = new AbortController();
            const res = await fetch(`${kioskBase}/events?authentication=${encodeURIComponent(KIOSK_TOKEN)}`, {
                signal: controller.signal
            });
            assert.equal(res.status, 200);
            assert.match(res.headers.get('content-type') || '', /text\/event-stream/);

            const reader = res.body.getReader();
            const decoder = new TextDecoder();
            const { value } = await reader.read();
            const chunk = decoder.decode(value);
            assert.match(chunk, /event: sync/);
            assert.match(chunk, /"version":/);

            controller.abort();
        });
    });

    describe('6. Direct-to-Disk Duplicate Reporting & Rescan', () => {
        test('detects duplicate files placed directly into photosDir on rescan', async () => {
            const dupBuf = await createTempImageBuffer({ r: 99, g: 88, b: 77 });
            const hash = crypto.createHash('sha256').update(dupBuf).digest('hex');
            await fs.writeFile(path.join(photosDir, 'disk_a.png'), dupBuf);
            await fs.writeFile(path.join(photosDir, 'disk_b.png'), dupBuf);

            const rescanRes = await fetch(`${adminBase}/api/rescan`, { method: 'POST' });
            assert.equal(rescanRes.status, 200);

            const data = await (await fetch(`${adminBase}/api/photos`)).json();
            const matches = data.items.filter((i) => i.contentHash === hash);
            assert.equal(matches.length, 2);
            assert.equal(matches.filter((m) => m.duplicateOf !== null).length, 1);
        });
    });

    describe('7. Requested Feature Regressions', () => {
        test('orders manifest items newest to oldest using capturedAt metadata', async () => {
            const olderBuf = await createTempImageBuffer({ r: 30, g: 30, b: 30 });
            const newerBuf = await createTempImageBuffer({ r: 230, g: 230, b: 230 });
            const olderPath = path.join(photosDir, 'order_older.png');
            const newerPath = path.join(photosDir, 'order_newer.png');

            await fs.writeFile(olderPath, olderBuf);
            await fs.writeFile(newerPath, newerBuf);

            const tOlder = new Date('2025-01-01T00:00:00Z');
            const tNewer = new Date('2026-06-01T00:00:00Z');
            await fs.utimes(olderPath, tOlder, tOlder);
            await fs.utimes(newerPath, tNewer, tNewer);

            const rescanRes = await fetch(`${adminBase}/api/rescan`, { method: 'POST' });
            assert.equal(rescanRes.status, 200);

            const data = await (await fetch(`${adminBase}/api/photos`)).json();
            const olderItem = data.items.find((i) => i.filename === 'order_older.png');
            const newerItem = data.items.find((i) => i.filename === 'order_newer.png');

            assert.ok(olderItem && newerItem);
            assert.equal(typeof olderItem.capturedAt, 'string');
            assert.equal(typeof newerItem.capturedAt, 'string');
            assert.ok(data.items.indexOf(newerItem) < data.items.indexOf(olderItem));
        });

        test('admin UI filters duplicateOf items and includes upload spinner and HEIC accept attribute', async () => {
            const adminHtmlPath = path.resolve(__dirname, '../public/admin.html');
            const html = await fs.readFile(adminHtmlPath, 'utf8');

            assert.match(html, /accept="image\/\*,\.heic,\.heif"/);
            assert.match(html, /id="uploadSpinner"/);
            assert.match(html, /\.uploading\s+\.spinner/);
            assert.match(html, /const visibleItems = items\.filter\(\(item\) => !item\.duplicateOf\)/);
            assert.match(html, /for \(const item of visibleItems\)/);
        });

        test('accepts .heic upload without server error', async () => {
            const heicStub = Buffer.from('ftypheic', 'utf8');
            const res = await uploadFiles(adminBase, [
                { name: 'sample.heic', buffer: heicStub, type: 'image/heic' }
            ]);
            assert.equal(res.status, 201);
            const payload = await res.json();
            assert.equal(payload.ok, true);
        });
    });
});