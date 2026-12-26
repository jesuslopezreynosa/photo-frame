import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import chokidar from 'chokidar';
import express from 'express';
import multer from 'multer';
import sharp from 'sharp';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const CLI_ARGS = new Set(process.argv.slice(2));
const IS_DEV =
    process.env.DEV_MODE === 'true' ||
    process.env.DEV_MODE === '1' ||
    CLI_ARGS.has('--dev');

const DEV_DATA_ROOT = path.join(__dirname, '.dev-data');

const CONFIG = Object.freeze({
    isDev: IS_DEV,
    kioskPort: Number(process.env.KIOSK_PORT || 8080),
    adminPort: Number(process.env.ADMIN_PORT || 8081),
    photosDir:
        process.env.PHOTOS_DIR ||
        (IS_DEV ? path.join(DEV_DATA_ROOT, 'photos') : '/data/photos'),
    cacheDir:
        process.env.CACHE_DIR ||
        (IS_DEV ? path.join(DEV_DATA_ROOT, 'cache') : '/data/cache'),
    publicDir: path.join(__dirname, 'public'),
    kioskToken: process.env.FRAME_KIOSK_TOKEN || '',
    maxUploadBytes: Number(process.env.MAX_UPLOAD_MB || 30) * 1024 * 1024,
    allowedExtensions: new Set(['.jpg', '.jpeg', '.png', '.webp', '.heic', '.heif', '.avif']),
    minDimension: 320,
    maxDimension: 3840,
    defaultQuality: 85,
    sseHeartbeatMs: 25000,
    rescanDebounceMs: 400
});

async function ensureDirectories() {
    await fs.mkdir(CONFIG.photosDir, { recursive: true });
    await fs.mkdir(CONFIG.cacheDir, { recursive: true });
    if (CONFIG.isDev) {
        console.log(`[dev] Using git-ignored data root: ${DEV_DATA_ROOT}`);
    }
}

let manifest = { version: Date.now().toString(), items: [] };
let idToFile = new Map();
const sseClients = new Set();
let rescanTimer = null;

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

function broadcastManifestUpdate() {
    const payload = `event: sync\ndata: ${JSON.stringify({ version: manifest.version, count: manifest.items.length })}\n\n`;
    for (const res of sseClients) {
        res.write(payload);
    }
}

let rebuildPromise = null;

async function rebuildManifest() {
    if (rebuildPromise) {
        return rebuildPromise;
    }

    rebuildPromise = (async () => {
        const entries = await fs.readdir(CONFIG.photosDir, { withFileTypes: true });
        const nextItems = [];
        const nextMap = new Map();

        for (const entry of entries) {
            if (!entry.isFile()) continue;
            const ext = path.extname(entry.name).toLowerCase();
            if (!CONFIG.allowedExtensions.has(ext)) continue;

            const fullPath = path.join(CONFIG.photosDir, entry.name);
            try {
                const stat = await fs.stat(fullPath);
                const meta = await sharp(fullPath).metadata();
                const id = generatePhotoId(entry.name);
                const orientation = (meta.width && meta.height)
                    ? (meta.width >= meta.height ? 'landscape' : 'portrait')
                    : 'unknown';

                nextMap.set(id, { filename: entry.name, fullPath });
                nextItems.push({
                    id,
                    filename: entry.name,
                    width: meta.width || null,
                    height: meta.height || null,
                    orientation,
                    sizeBytes: stat.size,
                    updatedAt: stat.mtime.toISOString()
                });
            } catch (err) {
                console.error(`Skipping unreadable image ${entry.name}:`, err.message);
            }
        }

        nextItems.sort((a, b) => a.filename.localeCompare(b.filename));
        idToFile = nextMap;
        manifest = {
            version: crypto.createHash('sha256').update(JSON.stringify(nextItems)).digest('hex').slice(0, 12),
            items: nextItems
        };

        broadcastManifestUpdate();
    })().finally(() => {
        rebuildPromise = null;
    });

    return rebuildPromise;
}

function scheduleRebuild() {
    if (rescanTimer) clearTimeout(rescanTimer);
    rescanTimer = setTimeout(() => {
        rebuildManifest().catch((err) => console.error('Manifest rebuild failed:', err));
    }, CONFIG.rescanDebounceMs);
}

async function purgeCacheForId(id) {
    const files = await fs.readdir(CONFIG.cacheDir).catch(() => []);
    const prefix = `${id}_`;
    await Promise.all(
        files
            .filter((name) => name.startsWith(prefix))
            .map((name) => fs.unlink(path.join(CONFIG.cacheDir, name)).catch(() => { }))
    );
}

async function getResizedImagePath(id, requestedWidth, requestedHeight, quality, allowRetry = true) {
    let entry = idToFile.get(id);
    if (!entry && allowRetry) {
        await rebuildManifest();
        entry = idToFile.get(id);
    }
    if (!entry) return null;

    const w = clamp(Number(requestedWidth) || 2048, CONFIG.minDimension, CONFIG.maxDimension);
    const h = clamp(Number(requestedHeight) || 2048, CONFIG.minDimension, CONFIG.maxDimension);
    const q = clamp(Number(quality) || CONFIG.defaultQuality, 60, 95);
    const cacheName = `${id}_${w}x${h}_q${q}.webp`;
    const cachePath = path.join(CONFIG.cacheDir, cacheName);

    try {
        await fs.access(cachePath);
        return cachePath;
    } catch {
        await sharp(entry.fullPath)
            .rotate()
            .resize({ width: w, height: h, fit: 'inside', withoutEnlargement: true })
            .webp({ quality: q })
            .toFile(cachePath);
        return cachePath;
    }
}

function requireOptionalAppToken(req, res, next) {
    if (!CONFIG.kioskToken) return next();
    const provided = typeof req.query.authentication === 'string' ? req.query.authentication : '';
    const expectedBuf = Buffer.from(CONFIG.kioskToken);
    const providedBuf = Buffer.from(provided);
    if (expectedBuf.length !== providedBuf.length || !crypto.timingSafeEqual(expectedBuf, providedBuf)) {
        return res.status(401).send('Unauthorized');
    }
    next();
}

function createKioskApp() {
    const app = express();
    app.disable('x-powered-by');
    app.use(requireOptionalAppToken);

    app.get('/', (_req, res) => {
        res.sendFile(path.join(CONFIG.publicDir, 'kiosk.html'));
    });

    app.get('/api/manifest', (_req, res) => {
        res.set('Cache-Control', 'no-store');
        res.json(manifest);
    });

    app.get('/api/photo/:id', async (req, res) => {
        try {
            const cachePath = await getResizedImagePath(req.params.id, req.query.w, req.query.h, req.query.q);
            if (!cachePath) return res.status(404).send('Not found');
            res.set('Cache-Control', 'private, max-age=86400');
            res.type('image/webp').sendFile(cachePath);
        } catch (err) {
            console.error('Image serve error:', err.message);
            res.status(500).send('Image processing failed');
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

    return app;
}

function createAdminApp() {
    const app = express();
    app.disable('x-powered-by');
    app.use(express.json());

    const storage = multer.diskStorage({
        destination: (_req, _file, cb) => cb(null, CONFIG.photosDir),
        filename: (_req, file, cb) => cb(null, sanitizeFilename(file.originalname))
    });

    const upload = multer({
        storage,
        limits: {
            fileSize: CONFIG.maxUploadBytes,
            files: 200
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

    app.get('/', (_req, res) => {
        res.sendFile(path.join(CONFIG.publicDir, 'admin.html'));
    });

    app.get('/api/photos', (_req, res) => {
        res.set('Cache-Control', 'no-store');
        res.json(manifest);
    });

    app.get('/api/thumb/:id', async (req, res) => {
        try {
            const cachePath = await getResizedImagePath(req.params.id, 480, 480, 75);
            if (!cachePath) return res.status(404).send('Not found');
            res.set('Cache-Control', 'private, max-age=86400');
            res.type('image/webp').sendFile(cachePath);
        } catch (err) {
            console.error('Thumbnail error:', err.message);
            res.status(500).send('Thumbnail generation failed');
        }
    });

    app.post('/api/upload', upload.any(), async (_req, res) => {
        await rebuildManifest();
        res.status(201).json({ ok: true, count: manifest.items.length, version: manifest.version });
    });

    app.delete('/api/photos/:id', async (req, res) => {
        const entry = idToFile.get(req.params.id);
        if (!entry) return res.status(404).json({ error: 'Photo not found' });

        await fs.unlink(entry.fullPath).catch(() => { });
        await purgeCacheForId(req.params.id);
        await rebuildManifest();
        res.json({ ok: true, version: manifest.version });
    });

    app.post('/api/rescan', async (_req, res) => {
        await rebuildManifest();
        res.json({ ok: true, count: manifest.items.length, version: manifest.version });
    });

    // app.use((err, _req, res, _next) => {
    //     console.error('Admin error:', err.message);
    //     res.status(400).json({ error: err.message });
    // });

    app.use((_req, res) => {
        res.status(404).json({ error: 'Not found' });
    });

    app.use((err, _req, res, _next) => {
        const status = Number(err.status || err.statusCode) || (err.code === 'LIMIT_FILE_SIZE' ? 413 : 400);
        console.error('Admin error:', err.message);
        res.status(status).json({ error: err.message });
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
