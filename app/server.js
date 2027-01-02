import { fileURLToPath } from 'node:url';
import chokidar from 'chokidar';
import crypto from 'node:crypto';
import decodeHeic from 'heic-decode';
import express from 'express';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import multer from 'multer';
import path from 'node:path';
import sharp from 'sharp';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const CLI_ARGS = new Set(process.argv.slice(2));
const IS_DEV = process.env.DEV_MODE === 'true' || process.env.DEV_MODE === '1' || CLI_ARGS.has('--dev');

const DEV_DATA_ROOT = path.join(__dirname, '.dev-data');
const PHOTO_ID_RE = /^[a-f0-9]{16}$/;

const CONFIG = Object.freeze({
    isDev: IS_DEV,
    kioskPort: Number(process.env.KIOSK_PORT || 8080),
    adminPort: Number(process.env.ADMIN_PORT || 8081),
    photosDir: path.resolve(
        process.env.PHOTOS_DIR ||
        (IS_DEV ? path.join(DEV_DATA_ROOT, 'photos') : '/data/photos')
    ),
    cacheDir: path.resolve(
        process.env.CACHE_DIR ||
        (IS_DEV ? path.join(DEV_DATA_ROOT, 'cache') : '/data/cache')
    ),
    uploadStagingDir: path.resolve(
        process.env.UPLOAD_STAGING_DIR ||
        (IS_DEV ? path.join(DEV_DATA_ROOT, 'staging') : '/data/staging')
    ),
    publicDir: path.resolve(__dirname, 'public'),
    kioskToken: process.env.FRAME_KIOSK_TOKEN || '',
    maxUploadBytes: Number(process.env.MAX_UPLOAD_MB || 30) * 1024 * 1024,
    allowedExtensions: new Set(['.jpg', '.jpeg', '.png', '.webp', '.heic', '.heif', '.avif']),
    minDimension: 320,
    maxDimension: 3840,
    defaultQuality: 85,
    sseHeartbeatMs: 25000,
    rescanDebounceMs: 400
});

let manifest = { version: Date.now().toString(), items: [] };
let idToFile = new Map();
let libraryHashes = new Set();
const sseClients = new Set();
let rescanTimer = null;
let mutationQueue = Promise.resolve();

function runSerialized(fn) {
    const next = mutationQueue.then(fn, fn);
    mutationQueue = next.catch(() => { });
    return next;
}

async function ensureDirectories() {
    await fsp.mkdir(CONFIG.photosDir, { recursive: true });
    await fsp.mkdir(CONFIG.cacheDir, { recursive: true });
    await fsp.mkdir(CONFIG.uploadStagingDir, { recursive: true });
    console.log('[config]', {
        isDev: CONFIG.isDev,
        photosDir: CONFIG.photosDir,
        cacheDir: CONFIG.cacheDir,
        uploadStagingDir: CONFIG.uploadStagingDir,
        publicDir: CONFIG.publicDir
    });
}

function generatePhotoId(filename) {
    return crypto.createHash('sha256').update(filename).digest('hex').slice(0, 16);
}

function sanitizeFilename(originalName) {
    const ext = path.extname(originalName).toLowerCase();
    const base = path.basename(originalName, ext).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
    const stamp = Date.now().toString(36);
    const rand = crypto.randomBytes(3).toString('hex');
    return `${base || 'photo'}_${stamp}_${rand}${ext}`;
}

function clamp(value, min, max) {
    return Math.min(Math.max(value, min), max);
}

function isDevToolsProbe(urlPath) {
    return urlPath === '/.well-known/appspecific/com.chrome.devtools.json';
}

function broadcastManifestUpdate() {
    const payload = `event: sync\ndata: ${JSON.stringify({ version: manifest.version, count: manifest.items.length })}\n\n`;
    for (const res of sseClients) {
        res.write(payload);
    }
}

function hashFile(filePath) {
    return new Promise((resolve, reject) => {
        const hash = crypto.createHash('sha256');
        const stream = fs.createReadStream(filePath);
        stream.on('error', reject);
        stream.on('data', (chunk) => hash.update(chunk));
        stream.on('end', () => resolve(hash.digest('hex')));
    });
}

function parseExifDateToIso(exifBuffer) {
    if (!Buffer.isBuffer(exifBuffer) || exifBuffer.length === 0) return null;
    const text = exifBuffer.toString('latin1');
    const match = text.match(/(\d{4}):(\d{2}):(\d{2}) (\d{2}):(\d{2}):(\d{2})/);
    if (!match) return null;
    const [, y, m, d, hh, mm, ss] = match;
    const iso = `${y}-${m}-${d}T${hh}:${mm}:${ss}Z`;
    return Number.isNaN(Date.parse(iso)) ? null : iso;
}

async function rebuildManifestUnlocked() {
    let entries;
    try {
        entries = await fsp.readdir(CONFIG.photosDir, { withFileTypes: true });
    } catch (err) {
        console.error('[manifest] Failed to read photosDir; keeping current manifest:', err.message);
        return manifest;
    }

    const nextItems = [];
    const nextMap = new Map();
    const nextHashes = new Set();
    const hashToFirstId = new Map();
    let skipped = 0;

    for (const entry of entries) {
        if (!entry.isFile()) continue;
        const ext = path.extname(entry.name).toLowerCase();
        if (!CONFIG.allowedExtensions.has(ext)) continue;

        const fullPath = path.join(CONFIG.photosDir, entry.name);
        try {
            const stat = await fsp.stat(fullPath);
            if (stat.size === 0) {
                skipped++;
                console.warn(`[manifest] Skipping 0-byte file: ${entry.name}`);
                continue;
            }

            let meta = {};
            try {
                meta = await sharp(fullPath, { failOn: 'none' }).metadata();
            } catch (metaErr) {
                if (ext !== '.heic' && ext !== '.heif') throw metaErr;
                try {
                    const decoded = await decodeHeic({ buffer: await fsp.readFile(fullPath) });
                    meta = { width: decoded.width, height: decoded.height };
                } catch {
                    meta = {};
                }
            }

            const contentHash = await hashFile(fullPath);
            const id = generatePhotoId(entry.name);
            const duplicateOf = hashToFirstId.get(contentHash) || null;
            if (!duplicateOf) {
                hashToFirstId.set(contentHash, id);
            }
            const orientation = (meta.width && meta.height)
                ? (meta.width >= meta.height ? 'landscape' : 'portrait')
                : 'unknown';
            const capturedAt = parseExifDateToIso(meta.exif) || stat.mtime.toISOString();

            nextMap.set(id, { filename: entry.name, fullPath });
            nextHashes.add(contentHash);
            nextItems.push({
                id,
                filename: entry.name,
                contentHash,
                duplicateOf,
                width: meta.width || null,
                height: meta.height || null,
                orientation,
                sizeBytes: stat.size,
                capturedAt,
                updatedAt: stat.mtime.toISOString()
            });
        } catch (err) {
            skipped++;
            console.error(`[manifest] Skipping unreadable image ${entry.name}:`, err.message);
        }
    }

    nextItems.sort((a, b) => {
        const timeDiff = Date.parse(b.capturedAt) - Date.parse(a.capturedAt);
        if (timeDiff !== 0) return timeDiff;
        return a.filename.localeCompare(b.filename);
    });
    idToFile = nextMap;
    libraryHashes = nextHashes;
    manifest = {
        version: crypto.createHash('sha256').update(JSON.stringify(nextItems)).digest('hex').slice(0, 12),
        items: nextItems
    };

    console.log(`[manifest] Rebuilt: ${nextItems.length} valid, ${skipped} skipped, version=${manifest.version}`);
    broadcastManifestUpdate();
    return manifest;
}

function rebuildManifest() {
    return runSerialized(rebuildManifestUnlocked);
}

function scheduleRebuild() {
    if (rescanTimer) clearTimeout(rescanTimer);
    rescanTimer = setTimeout(() => {
        rebuildManifest().catch((err) => console.error('[watcher] Manifest rebuild failed:', err));
    }, CONFIG.rescanDebounceMs);
}

async function purgeCacheForId(id) {
    const files = await fsp.readdir(CONFIG.cacheDir).catch(() => []);
    const prefix = `${id}_`;
    await Promise.all(
        files
            .filter((name) => name.startsWith(prefix))
            .map((name) => fsp.unlink(path.join(CONFIG.cacheDir, name)).catch(() => { }))
    );
}

async function moveFile(srcPath, destPath) {
    try {
        await fsp.rename(srcPath, destPath);
    } catch (err) {
        if (err.code !== 'EXDEV') throw err;
        await fsp.copyFile(srcPath, destPath);
        await fsp.unlink(srcPath).catch(() => { });
    }
}

async function getResizedImagePath(id, requestedWidth, requestedHeight, quality, allowRetry = true) {
    const rawId = String(id || '');
    const cleanId = rawId.replace(/\.(webp|jpg|jpeg|png)$/i, '');
    if (!PHOTO_ID_RE.test(cleanId)) return null;

    let entry = idToFile.get(cleanId);

    if (!entry && allowRetry) {
        console.warn(`[cache] ID miss for ${rawId} (clean=${cleanId}, mapSize=${idToFile.size}); rebuilding manifest`);
        await rebuildManifest();
        entry = idToFile.get(cleanId);
    }

    if (!entry) {
        console.warn(`[cache] ID still missing after retry: ${rawId} (clean=${cleanId})`);
        return null;
    }

    const w = clamp(Number(requestedWidth) || 2048, CONFIG.minDimension, CONFIG.maxDimension);
    const h = clamp(Number(requestedHeight) || 2048, CONFIG.minDimension, CONFIG.maxDimension);
    const q = clamp(Number(quality) || CONFIG.defaultQuality, 60, 95);
    const cacheName = `${cleanId}_${w}x${h}_q${q}.webp`;
    const cachePath = path.resolve(CONFIG.cacheDir, cacheName);
    const tempPath = `${cachePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;

    try {
        const stat = await fsp.stat(cachePath);
        if (stat.size > 0) return cachePath;
    } catch {
        // Generate below.
    }

    try {
        await sharp(entry.fullPath, { failOn: 'none' })
            .rotate()
            .resize({ width: w, height: h, fit: 'inside', withoutEnlargement: true })
            .webp({ quality: q })
            .toFile(tempPath);
    } catch (sharpErr) {
        const ext = path.extname(entry.fullPath).toLowerCase();
        if (ext !== '.heic' && ext !== '.heif') {
            await fsp.unlink(tempPath).catch(() => { });
            console.error(`[cache] sharp/rename failed for id=${cleanId}:`, sharpErr);
            throw sharpErr;
        }

        try {
            const inputBuf = await fsp.readFile(entry.fullPath);
            const { width, height, data } = await decodeHeic({ buffer: inputBuf });
            await sharp(Buffer.from(data), {
                raw: { width, height, channels: 4 }
            })
                .rotate()
                .resize({ width: w, height: h, fit: 'inside', withoutEnlargement: true })
                .webp({ quality: q })
                .toFile(tempPath);
        } catch (heicErr) {
            await fsp.unlink(tempPath).catch(() => { });
            console.error(`[cache] HEIC fallback failed for id=${cleanId}:`, heicErr);
            throw heicErr;
        }
    }

    try {
        await fsp.rename(tempPath, cachePath);
        const finalStat = await fsp.stat(cachePath);
        return finalStat.size > 0 ? cachePath : null;
    } catch (err) {
        await fsp.unlink(tempPath).catch(() => { });
        console.error(`[cache] rename failed for id=${cleanId}:`, err);
        throw err;
    }
}

function sendCachedWebp(req, res, cachePath, errorLabel) {
    res.set('Cache-Control', 'private, max-age=86400');
    res.type('image/webp');
    res.sendFile(cachePath, (err) => {
        if (!err) return;
        console.error(`[${errorLabel}] sendFile failed`, {
            url: req.originalUrl,
            headersSent: res.headersSent,
            writableEnded: res.writableEnded,
            code: err.code,
            statusCode: err.statusCode
        });
        if (res.headersSent || res.writableEnded || res.destroyed) return;

        if (!fs.existsSync(cachePath)) {
            res.status(404).end();
            return;
        }

        const stream = fs.createReadStream(cachePath);
        stream.on('error', (streamErr) => {
            console.error(`[${errorLabel}] stream fallback failed:`, streamErr);
            if (!res.headersSent && !res.writableEnded) res.status(404).end();
        });
        stream.pipe(res);
    });
}

function requireKioskToken(req, res, next) {
    if (!CONFIG.kioskToken && CONFIG.isDev) return next();
    if (!CONFIG.kioskToken) {
        return res.status(401).type('text/plain').send('Unauthorized');
    }
    const provided = typeof req.query.authentication === 'string' ? req.query.authentication : '';
    const expectedBuf = Buffer.from(CONFIG.kioskToken, 'utf8');
    const providedBuf = Buffer.from(provided, 'utf8');
    if (expectedBuf.length !== providedBuf.length || !crypto.timingSafeEqual(expectedBuf, providedBuf)) {
        return res.status(401).type('text/plain').send('Unauthorized');
    }
    next();
}

function createKioskApp() {
    const app = express();
    app.disable('x-powered-by');

    // Enforce token gate before serving any static PWA assets.
    app.use(requireKioskToken);
    app.use(express.static(CONFIG.publicDir, { index: false, dotfiles: 'ignore' }));

    app.get('/favicon.ico', (_req, res) => res.status(204).end());

    app.get('/', (_req, res) => {
        const filePath = path.join(CONFIG.publicDir, 'kiosk.html');
        res.sendFile(filePath, (err) => {
            if (err && !res.headersSent) {
                console.error('[kiosk] kiosk.html sendFile error:', err);
                res.status(404).type('text/plain').send('Not found');
            }
        });
    });

    app.get('/api/manifest', (_req, res) => {
        res.set('Cache-Control', 'no-store');
        res.json(manifest);
    });

    app.get('/api/photo/:id', async (req, res) => {
        try {
            const cachePath = await getResizedImagePath(req.params.id, req.query.w, req.query.h, req.query.q);
            if (!cachePath) return res.status(404).type('text/plain').send('Not found');
            sendCachedWebp(req, res, cachePath, 'Image serve error');
        } catch (err) {
            console.error('[kiosk] /api/photo error:', req.originalUrl, err);
            if (!res.headersSent) res.status(500).type('text/plain').send('Image processing failed');
        }
    });

    app.get('/events', (req, res) => {
        res.set({
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache, no-transform',
            'Connection': 'keep-alive',
            'X-Accel-Buffering': 'no'
        });
        res.flushHeaders();
        res.write(`event: sync\ndata: ${JSON.stringify({ version: manifest.version, count: manifest.items.length })}\n\n`);
        sseClients.add(res);

        const heartbeat = setInterval(() => {
            res.write(': keepalive\n\n');
        }, CONFIG.sseHeartbeatMs);

        req.on('close', () => {
            clearInterval(heartbeat);
            sseClients.delete(res);
        });
    });

    app.use((req, res) => {
        if (!isDevToolsProbe(req.originalUrl)) {
            console.warn('[kiosk] 404:', req.method, req.originalUrl);
        }
        res.status(404).type('text/plain').send('Not found');
    });

    app.use((err, req, res, _next) => {
        console.error('[kiosk] error middleware:', req.method, req.originalUrl, err);
        if (!res.headersSent) res.status(500).type('text/plain').send('Internal error');
    });

    return app;
}

function createAdminApp() {
    const app = express();
    app.disable('x-powered-by');
    app.use(express.json());

    const storage = multer.diskStorage({
        destination: (_req, _file, cb) => cb(null, CONFIG.uploadStagingDir),
        filename: (_req, file, cb) => cb(null, sanitizeFilename(file.originalname))
    });

    const upload = multer({
        storage,
        limits: {
            fileSize: CONFIG.maxUploadBytes,
            files: 500
        },
        fileFilter: (_req, file, cb) => {
            if (file.fieldname !== 'photos') {
                return cb(new Error(`Unexpected form field: ${file.fieldname}`));
            }
            const ext = path.extname(file.originalname).toLowerCase();
            if (!CONFIG.allowedExtensions.has(ext)) {
                return cb(new Error(`Unsupported file extension: ${ext}`));
            }
            cb(null, true);
        }
    });

    app.get('/favicon.ico', (_req, res) => res.status(204).end());

    app.get('/', (_req, res) => {
        const filePath = path.join(CONFIG.publicDir, 'admin.html');
        res.sendFile(filePath, (err) => {
            if (err && !res.headersSent) {
                console.error('[admin] admin.html sendFile error:', err);
                res.status(404).json({ error: 'Not found' });
            }
        });
    });

    app.get('/api/photos', (_req, res) => {
        res.set('Cache-Control', 'no-store');
        res.json(manifest);
    });

    app.get('/api/thumb/:id', async (req, res) => {
        try {
            const cachePath = await getResizedImagePath(req.params.id, 480, 480, 75);
            if (!cachePath) return res.status(404).json({ error: 'Not found' });
            sendCachedWebp(req, res, cachePath, 'Thumbnail serve error');
        } catch (err) {
            console.error('[admin] /api/thumb error:', req.originalUrl, err);
            if (!res.headersSent) res.status(500).json({ error: 'Thumbnail generation failed' });
        }
    });

    app.post(
        '/api/upload',
        (req, res, next) => {
            upload.any()(req, res, (err) => {
                if (err) {
                    console.error('[admin] multer upload error:', {
                        code: err.code,
                        field: err.field,
                        message: err.message
                    });
                    return next(err);
                }
                next();
            });
        },
        async (req, res) => {
            const files = Array.isArray(req.files) ? req.files : [];
            const result = await runSerialized(async () => {
                const seenInBatch = new Set();
                const uploaded = [];
                const duplicates = [];

                try {
                    for (const file of files) {
                        const digest = await hashFile(file.path);
                        if (libraryHashes.has(digest) || seenInBatch.has(digest)) {
                            await fsp.unlink(file.path).catch(() => { });
                            duplicates.push({ originalName: file.originalname, sha256: digest });
                            continue;
                        }
                        seenInBatch.add(digest);
                        const destPath = path.join(CONFIG.photosDir, file.filename);
                        await moveFile(file.path, destPath);
                        uploaded.push({ originalName: file.originalname, filename: file.filename, sha256: digest });
                    }
                } finally {
                    await rebuildManifestUnlocked();
                }

                return { uploaded, duplicates };
            });

            const { uploaded, duplicates } = result;
            if (duplicates.length > 0) {
                console.log(
                    '[admin] Sample duplicates:',
                    duplicates.slice(0, 10).map((d) => `${d.originalName} (${d.sha256.slice(0, 8)})`)
                );
            }
            console.log(`[admin] Upload complete: ${uploaded.length} uploaded, ${duplicates.length} duplicate(s)`);
            res.status(201).json({
                ok: true,
                uploadedCount: uploaded.length,
                duplicateCount: duplicates.length,
                duplicates,
                count: manifest.items.length,
                version: manifest.version
            });
        }
    );

    app.delete('/api/photos/:id', async (req, res) => {
        const photoId = req.params.id;
        if (!PHOTO_ID_RE.test(photoId)) {
            return res.status(400).json({ error: 'Invalid photo ID' });
        }

        const deleted = await runSerialized(async () => {
            const entry = idToFile.get(photoId);
            if (!entry) return false;

            await fsp.unlink(entry.fullPath).catch(() => { });
            await purgeCacheForId(photoId);
            await rebuildManifestUnlocked();
            return true;
        });

        if (!deleted) {
            return res.status(404).json({ error: 'Photo not found' });
        }

        res.json({ ok: true, version: manifest.version });
    });

    app.post('/api/rescan', async (_req, res) => {
        await rebuildManifest();
        res.json({ ok: true, count: manifest.items.length, version: manifest.version });
    });

    app.use((req, res) => {
        if (!isDevToolsProbe(req.originalUrl)) {
            console.warn('[admin] 404:', req.method, req.originalUrl);
        }
        res.status(404).json({ error: 'Not found' });
    });

    app.use((err, req, res, _next) => {
        const status = Number(err.status || err.statusCode) || (err.code === 'LIMIT_FILE_SIZE' ? 413 : 400);
        console.error('[admin] error middleware:', req.method, req.originalUrl, err);
        if (!res.headersSent) res.status(status).json({ error: status >= 500 ? 'Internal server error' : err.message });
    });

    return app;
}

async function start() {
    await ensureDirectories();
    await rebuildManifest();

    chokidar
        .watch(CONFIG.photosDir, { ignoreInitial: true, depth: 0 })
        .on('add', scheduleRebuild)
        .on('unlink', scheduleRebuild);

    createKioskApp().listen(CONFIG.kioskPort, '0.0.0.0', () => {
        console.log(`Kiosk listener active on :${CONFIG.kioskPort}`);
    });

    createAdminApp().listen(CONFIG.adminPort, '0.0.0.0', () => {
        console.log(`Admin listener active on :${CONFIG.adminPort}`);
    });
}

start().catch((err) => {
    console.error('Fatal startup error:', err);
    process.exit(1);
});
