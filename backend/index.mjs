/**
 * Card Vault —— 角色卡冷热分离（酒馆服务端插件）
 * =================================================
 * 解决的问题：characters 目录里卡太多 → 每次刷新角色列表都要把每张卡读一遍
 * （实测约 2ms/张，2000 张≈4.5 秒，4000 张≈9 秒）。
 *
 * 做法：把暂时不玩的卡「移出」characters，放进冷库目录。酒馆的
 * /api/characters/all 只扫 characters 顶层 .png（src/endpoints/characters.js:1468），
 * 所以移出去的卡：
 *   - 不进角色列表
 *   - 不参与 statSync / readdirSync(chats) / 磁盘缓存读取
 *   - 完全不占内存
 * 需要时一键移回来，自动出现在列表里。
 *
 * 为什么是零依赖：PNG 的卡数据在 tEXt chunk 的 "chara" 关键字里，
 * 这里自己按 chunk 头顺序找，只读头部几 KB，不读几百 KB 的 IDAT 图像数据，
 * 比整文件读 + png-chunks-extract 快一个数量级。
 *
 * 目录约定：
 *   <冷库根>/cold/<avatar>.png     冷卡文件（文件名与酒馆里的 avatar 完全一致）
 *   <冷库根>/vault-index.json      卡名/标签/体积/入库时间索引
 *   <冷库根>/vault-log.jsonl       每次操作的审计日志（只追加）
 * 冷库根默认 D:/card-vault，可用环境变量 CARD_VAULT_ROOT 覆盖。
 */

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

export const info = {
    id: 'card-vault',
    name: 'Card Vault 卡库冷热分离',
    description: '把不常用的角色卡移出 characters 存进冷库，需要时一键取回；冷库里的卡酒馆完全不加载，不占内存不拖慢列表。',
};

const VAULT_ROOT = process.env.CARD_VAULT_ROOT
    || (process.platform === 'win32' ? 'D:/card-vault' : '/opt/card-vault');

/* ─── 多用户（2026-12-07 起）─────────────────────────────────────────
 * 每个酒馆账号一套完全独立的冷库，互相看不见、同名不冲突：
 *   <根>/users/<handle>/cold/            冷卡文件
 *   <根>/users/<handle>/vault-index.json 索引
 *   <根>/users/<handle>/vault-log.jsonl  审计日志
 *   <根>/users/<handle>/thumbs/          缩略图缓存
 *
 * 旧结构（v4 及以前）是全局共用一个 cold/ + 一份 vault-index.json，
 * 索引的 key 就是文件名，所以跨用户重名会被判成「已存在」直接拒。
 * 老数据由迁移脚本一次性搬进 users/lirui/，老路径不再读写。 */
const USER_ROOT = path.join(VAULT_ROOT, 'users');
const THUMB_WIDTH = 200;
const THUMB_QUALITY = 80;

/** 取当前登录账号的 handle。取不到就抛错 ——
 *  绝不能 fallback 成 default-user，那等于又退回「大家一起用同一套」。 */
function handleOf(req) {
    const handle = req?.user?.profile?.handle;
    if (!handle) throw new Error('拿不到当前用户（未登录？）');
    const h = String(handle);
    /* handle 会被拼进路径，只放行安全字符，杜绝 ../ */
    if (!/^[A-Za-z0-9_.-]{1,64}$/.test(h)) throw new Error(`用户名不合法：${h}`);
    return h;
}

/** 当前用户的冷库四件套（冷库/索引/日志/缩略图），目录不存在就建。 */
function vaultOf(req) {
    const root = path.join(USER_ROOT, handleOf(req));
    const coldDir = path.join(root, 'cold');
    const thumbDir = path.join(root, 'thumbs');
    fs.mkdirSync(coldDir, { recursive: true });
    fs.mkdirSync(thumbDir, { recursive: true });
    return {
        root,
        coldDir,
        thumbDir,
        indexFile: path.join(root, 'vault-index.json'),
        logFile: path.join(root, 'vault-log.jsonl'),
    };
}

/* ------------------------------------------------------------------ */
/* 基础工具                                                            */
/* ------------------------------------------------------------------ */

function ensureDirs(v) {
    fs.mkdirSync(v.coldDir, { recursive: true });
    fs.mkdirSync(v.thumbDir, { recursive: true });
}

/** 只接受 characters/冷库里真实存在的文件名，杜绝路径穿越。
 *  注意：不能 trim —— 实测库里存在「 HIGHSCHOOL OF THE DEAD.png」这类
 *  带前导空格的文件名（下载工具留下的），trim 后就匹配不到了。 */
function safeName(input) {
    const base = path.basename(String(input ?? ''));
    if (!base || base === '.' || base === '..') throw new Error('非法文件名');
    if (!/\.png$/i.test(base)) throw new Error('只接受 .png 文件');
    return base;
}

/** 列表里显示的那个名字：有 name 用 name，没有就用文件名去掉 .png */
function cardTitle(it) {
    const name = String(it?.name ?? '').trim();
    return name || String(it?.file ?? '').replace(/\.png$/i, '');
}

function readJSON(file, fallback) {
    try {
        return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
        return fallback;
    }
}

function writeJSON(file, data) {
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmp, file);
}

function appendLog(v, entry) {
    try {
        fs.appendFileSync(v.logFile, JSON.stringify({ t: new Date().toISOString(), ...entry }) + '\n', 'utf8');
    } catch {
        /* 日志写失败不影响主流程 */
    }
}

/** 同盘 rename 瞬时完成；跨盘（EXDEV）退化为复制 + 校验 + 删源 */
function moveFile(src, dst) {
    try {
        fs.renameSync(src, dst);
        return;
    } catch (err) {
        if (err.code !== 'EXDEV') throw err;
        fs.copyFileSync(src, dst);
        const a = fs.statSync(src).size;
        const b = fs.statSync(dst).size;
        if (a !== b) {
            try { fs.unlinkSync(dst); } catch { /* ignore */ }
            throw new Error(`复制校验失败（${a} != ${b}）`);
        }
        fs.unlinkSync(src);
    }
}

/* ------------------------------------------------------------------ */
/* PNG 元数据快读                                                       */
/* ------------------------------------------------------------------ */
/*
 * 只顺序遍历 chunk 头（8 字节），遇到 IDAT 用 pos 直接跳过几百 KB 的图像数据，
 * 不把 IDAT 读进内存。这样既能找到卡数据，又不用整文件读。
 *
 * 关键：卡数据（tEXt 的 chara / ccv3）位置不固定 —— 有的卡是
 *   IHDR → tEXt → IDAT → IEND（打图工具写的）
 * 有的是
 *   IHDR → IDAT → tEXt → IEND（chub / 卡站下载的常见情形）
 * 所以绝对不能在遇到 IDAT 时提前收工。
 */

const PNG_MAGIC = '\x89PNG\r\n\x1a\n';

function decodeTextChunk(type, data, zero) {
    if (type === 'tEXt') {
        return data.toString('utf8', zero + 1);
    }
    if (type === 'zTXt') {
        // keyword \0 compressionMethod(1) compressedText
        return zlib.inflateSync(data.subarray(zero + 2)).toString('utf8');
    }
    // iTXt: keyword \0 compFlag(1) compMethod(1) langTag \0 translatedKeyword \0 text
    const compFlag = data[zero + 1];
    const rest = data.subarray(zero + 3);
    const z1 = rest.indexOf(0);
    const afterLang = rest.subarray(z1 + 1);
    const z2 = afterLang.indexOf(0);
    const body = afterLang.subarray(z2 + 1);
    return compFlag === 1 ? zlib.inflateSync(body).toString('utf8') : body.toString('utf8');
}

/** 把整张卡的 JSON 取出来。成功时 { card, bytes }，失败时 { card: null, error }。
 *  与 readCardMeta 共用一条读盘路径：只顺序看 chunk 头，IDAT 整块跳过。 */
function extractCardJson(file) {
    const out = { card: null, bytes: 0, error: null };
    let fd;
    try {
        fd = fs.openSync(file, 'r');
        const total = fs.fstatSync(fd).size;
        const head = Buffer.alloc(8);
        if (fs.readSync(fd, head, 0, 8, 0) !== 8 || head.toString('latin1') !== PNG_MAGIC) {
            out.error = '不是 PNG 文件';
            return out;
        }

        let raw = null;
        let pos = 8;
        let guard = 0;
        const hdr = Buffer.alloc(8);

        while (pos + 8 <= total && guard++ < 20000) {
            fs.readSync(fd, hdr, 0, 8, pos);
            const len = hdr.readUInt32BE(0);
            const type = hdr.toString('latin1', 4, 8);

            if (type === 'IEND') break;

            const isText = type === 'tEXt' || type === 'zTXt' || type === 'iTXt';
            if (isText && len > 0 && len < 32 * 1024 * 1024 && pos + 8 + len <= total) {
                const data = Buffer.alloc(len);
                fs.readSync(fd, data, 0, len, pos + 8);
                const zero = data.indexOf(0);
                if (zero > 0) {
                    const keyword = data.toString('latin1', 0, zero);
                    if (keyword === 'chara' || keyword === 'ccv3') {
                        try {
                            raw = decodeTextChunk(type, data, zero);
                        } catch {
                            raw = null;
                        }
                        if (raw) break;
                    }
                }
            }

            // 跳过本 chunk 的数据区（IDAT 就在这里被整块跳过，不进内存）
            pos += 12 + len;
        }

        if (!raw) {
            out.error = '这张 PNG 里没有角色卡数据（chara / ccv3 都找不到）';
            return out;
        }

        let card = JSON.parse(Buffer.from(raw.trim(), 'base64').toString('utf8'));
        /* 有些导出工具把卡 JSON 又当字符串编码了一层，这里拆一次 */
        if (typeof card === 'string') card = JSON.parse(card);
        out.card = card;
        out.bytes = total;
    } catch (err) {
        out.error = String(err?.message ?? err);
    } finally {
        if (fd !== undefined) {
            try { fs.closeSync(fd); } catch { /* ignore */ }
        }
    }
    return out;
}

function readCardMeta(file) {
    const meta = { name: null, creator: null, tags: [], spec: null };
    try {
        const { card } = extractCardJson(file);
        if (!card) return meta;
        const root = card?.data ?? card;
        meta.name = typeof root?.name === 'string' ? root.name : null;
        meta.creator = typeof root?.creator === 'string' ? root.creator
            : (typeof card?.creator === 'string' ? card.creator : null);
        if (Array.isArray(root?.tags)) meta.tags = root.tags.map(String).slice(0, 40);
        meta.spec = card?.spec ?? null;
    } catch {
        /* 坏卡就当没有元数据，不影响搬运 */
    }
    return meta;
}

/* ------------------------------------------------------------------ */
/* 缩略图（200px jpeg，落盘缓存）                                       */
/* ------------------------------------------------------------------ */
/* 只用酒馆 node_modules 里现成的纯 JS 库（pngjs 解 PNG、jpeg-js 编 JPEG），零额外依赖。
 * 生成失败（坏图 / 超大图 / APNG）就返回 null，调用方退回原图。 */

let codecs = null;

/** 酒馆自带的纯 JS 编解码器：pngjs 解 PNG、jpeg-js 编 JPEG。
 *  不用酒馆的 jimp —— 它的 WASM 解码器要靠 fetch 拉 .wasm，在 Node 里直接 fetch failed。 */
async function loadCodecs() {
    if (codecs !== null) return codecs;
    try {
        const png = await import('pngjs');
        const jpeg = await import('jpeg-js');
        codecs = { PNG: png.PNG, jpeg };
    } catch (err) {
        console.warn('[card-vault] 拿不到 pngjs / jpeg-js，缩略图退回原图：', String(err?.message ?? err));
        codecs = false;
    }
    return codecs;
}

/* 这台机器只有 2.4 GB 内存，一张 2048×3072 的卡解码就是 25 MB，
 * 所以生成限并发 2，超大图直接放弃（退回原图）。 */
const THUMB_CONCURRENCY = 2;
const THUMB_MAX_PIXELS = 20 * 1000 * 1000;   /* 实测最大一张 4096×4096 = 16.8M */
const THUMB_BIG_PIXELS = 8 * 1000 * 1000;    /* 超过这个尺寸解码要 60~70 MB，同一时刻只许跑一张 */
let thumbActive = 0;
let thumbBigActive = 0;
const thumbWaiters = [];

function wakeThumbWaiters() {
    const all = thumbWaiters.splice(0);
    all.forEach(fn => fn());
}

async function withThumbSlot(fn, big = false) {
    while (thumbActive >= THUMB_CONCURRENCY || (big && thumbBigActive >= 1)) {
        await new Promise(resolve => thumbWaiters.push(resolve));
    }
    thumbActive++;
    if (big) thumbBigActive++;
    try {
        return await fn();
    } finally {
        thumbActive--;
        if (big) thumbBigActive--;
        wakeThumbWaiters();
    }
}

/** 只读 PNG 头 24 字节拿宽高，不用先解码（决定要不要限流 / 放不放弃） */
function pngSizeOf(file) {
    try {
        const fd = fs.openSync(file, 'r');
        const head = Buffer.alloc(24);
        try { fs.readSync(fd, head, 0, 24, 0); } finally { fs.closeSync(fd); }
        if (head.toString('latin1', 1, 4) !== 'PNG') return null;
        return { width: head.readUInt32BE(16), height: head.readUInt32BE(20) };
    } catch {
        return null;
    }
}

/** 面积平均缩放（比最近邻干净，缩略图上人脸的边不会锯齿） */
function downscaleRgba(src, sw, sh, dw, dh) {
    const out = Buffer.alloc(dw * dh * 4);
    const xr = sw / dw;
    const yr = sh / dh;
    for (let y = 0; y < dh; y++) {
        const y0 = Math.floor(y * yr);
        const y1 = Math.min(sh, Math.max(y0 + 1, Math.floor((y + 1) * yr)));
        for (let x = 0; x < dw; x++) {
            const x0 = Math.floor(x * xr);
            const x1 = Math.min(sw, Math.max(x0 + 1, Math.floor((x + 1) * xr)));
            let r = 0, g = 0, b = 0, a = 0, n = 0;
            for (let yy = y0; yy < y1; yy++) {
                let i = (yy * sw + x0) * 4;
                for (let xx = x0; xx < x1; xx++) {
                    r += src[i]; g += src[i + 1]; b += src[i + 2]; a += src[i + 3];
                    i += 4;
                    n++;
                }
            }
            const o = (y * dw + x) * 4;
            out[o] = r / n;
            out[o + 1] = g / n;
            out[o + 2] = b / n;
            out[o + 3] = a / n;
        }
    }
    return out;
}

const thumbJobs = new Map();   /* file → Promise，防并发重复生成同一张 */

/**
 * 生成/复用一张缩略图。源文件比缩略图新时会重做（汉化改写卡就靠这个刷新）。
 * @param {string} file 文件名（与酒馆 avatar 一致，含 .png）
 * @param {string} srcPath 原图绝对路径
 * @param {string} thumbDir 该用户自己的缩略图目录（多用户后不能共用）
 * @returns {Promise<string|null>} 缩略图路径，失败为 null
 */
export async function buildThumb(file, srcPath, thumbDir) {
    const dest = path.join(thumbDir, `${file}.jpg`);
    try {
        if (fs.existsSync(dest)) {
            const a = fs.statSync(srcPath).mtimeMs;
            const b = fs.statSync(dest).mtimeMs;
            if (b >= a) return dest;
        }
    } catch { /* 继续重建 */ }

    /* 去重 key 必须带目录：不同用户允许有同名卡，只按文件名会把 A 的图发给 B */
    const jobKey = `${thumbDir}|${file}`;
    if (thumbJobs.has(jobKey)) return thumbJobs.get(jobKey);

    const dims = pngSizeOf(srcPath);
    const pixels = dims ? dims.width * dims.height : 0;
    if (pixels > THUMB_MAX_PIXELS) {
        console.warn(`[card-vault] ${file} 太大（${dims.width}×${dims.height}），缩略图跳过，预览仍可用`);
        return null;
    }
    const big = pixels > THUMB_BIG_PIXELS;

    const job = withThumbSlot(async () => {
        const c = await loadCodecs();
        if (!c) return null;
        try {
            const png = c.PNG.sync.read(fs.readFileSync(srcPath));
            const dw = Math.min(THUMB_WIDTH, png.width);
            const dh = Math.max(1, Math.round((png.height * dw) / png.width));
            const data = dw === png.width ? png.data : downscaleRgba(png.data, png.width, png.height, dw, dh);
            const buf = c.jpeg.encode({ data, width: dw, height: dh }, THUMB_QUALITY).data;
            fs.mkdirSync(thumbDir, { recursive: true });
            const tmp = `${dest}.tmp-${process.pid}-${Date.now()}`;
            fs.writeFileSync(tmp, buf);
            fs.renameSync(tmp, dest);
            return dest;
        } catch (err) {
            console.warn(`[card-vault] 缩略图生成失败 ${file}：`, String(err?.message ?? err));
            return null;
        }
    }, big).finally(() => thumbJobs.delete(jobKey));

    thumbJobs.set(jobKey, job);
    return job;
}

/** 酒馆自己的头像缩略图（同一张卡进冷库前它可能已经生成过），够小就直接拿来用 */
function stThumbOf(d, file) {
    const dir = d.thumbnailsAvatar || d.thumbnails;
    if (!dir) return null;
    const p = path.join(dir, file);
    try {
        if (!fs.existsSync(p)) return null;
        const st = fs.statSync(p);
        if (st.size > 300 * 1024) return null;
        const head = Buffer.alloc(3);
        const fd = fs.openSync(p, 'r');
        try { fs.readSync(fd, head, 0, 3, 0); } finally { fs.closeSync(fd); }
        /* 只认 JPEG（FF D8 FF）：酒馆缩略图默认是 jpg，是 PNG 就自己重做 */
        return head[0] === 0xFF && head[1] === 0xD8 && head[2] === 0xFF ? p : null;
    } catch {
        return null;
    }
}

/* ------------------------------------------------------------------ */
/* 用户目录                                                            */
/* ------------------------------------------------------------------ */

function dirsOf(req) {
    const d = req.user?.directories;
    if (!d?.characters) throw new Error('拿不到当前用户的 characters 目录（未登录？）');
    return d;
}

function listPngs(dir) {
    try {
        return fs.readdirSync(dir).filter(f => /\.png$/i.test(f));
    } catch {
        return [];
    }
}

function coldEntries(v) {
    const index = readJSON(v.indexFile, {});
    const files = listPngs(v.coldDir);
    const entries = [];
    let dirty = false;
    for (const file of files) {
        let meta = index[file];
        if (!meta) {
            const full = path.join(v.coldDir, file);
            const m = readCardMeta(full);
            meta = { ...m, size: fs.statSync(full).size, frozenAt: null };
            index[file] = meta;
            dirty = true;
        }
        if (typeof meta.size !== 'number') {
            try { meta.size = fs.statSync(path.join(v.coldDir, file)).size; } catch { meta.size = 0; }
            dirty = true;
        }
        entries.push({ file, ...meta });
    }
    if (dirty) {
        const pruned = { ...index };
        for (const key of Object.keys(pruned)) {
            if (!files.includes(key)) delete pruned[key];
        }
        writeJSON(v.indexFile, pruned);
    }
    return entries;
}

/* ------------------------------------------------------------------ */
/* 插件初始化                                                          */
/* ------------------------------------------------------------------ */

export async function init(router) {
    /* 多用户后不再有全局冷库目录：每个请求进来时由 vaultOf(req) 懒建自己的四件套 */

    /* ---- 状态：热库/冷库各多少张 ---- */
    router.get('/status', (req, res) => {
        try {
            const d = dirsOf(req);
            const v = vaultOf(req);
            const hot = listPngs(d.characters);
            let hotBytes = 0;
            for (const f of hot) {
                try { hotBytes += fs.statSync(path.join(d.characters, f)).size; } catch { /* ignore */ }
            }
            const cold = listPngs(v.coldDir);
            let coldBytes = 0;
            for (const f of cold) {
                try { coldBytes += fs.statSync(path.join(v.coldDir, f)).size; } catch { /* ignore */ }
            }
            res.json({
                hot: hot.length,
                hotBytes,
                cold: cold.length,
                coldBytes,
                hotPath: d.characters,
                coldPath: v.coldDir,
            });
        } catch (err) {
            res.status(500).json({ error: String(err?.message ?? err) });
        }
    });

    /* ---- 冷库列表（分页 + 搜索） ---- */
    router.get('/list', (req, res) => {
        try {
            const limit = Math.min(Number(req.query.limit) || 60, 300);
            const offset = Math.max(Number(req.query.offset) || 0, 0);
            const q = String(req.query.q ?? '').trim().toLowerCase();
            const sort = String(req.query.sort ?? 'frozen');

            let items = coldEntries(vaultOf(req));
            if (q) {
                /* 只按「卡片显示的名字」搜（2026-12-05）：
                 * 不再匹配文件名、作者、标签 —— 打「富」就只出名字里带「富」的卡。 */
                items = items.filter(it => cardTitle(it).toLowerCase().includes(q));
            }
            if (sort === 'name') {
                items.sort((a, b) => String(a.name ?? a.file).localeCompare(String(b.name ?? b.file), 'zh'));
            } else if (sort === 'size') {
                items.sort((a, b) => (b.size ?? 0) - (a.size ?? 0));
            } else {
                items.sort((a, b) => (b.frozenAt ?? 0) - (a.frozenAt ?? 0) || String(a.name ?? a.file).localeCompare(String(b.name ?? b.file), 'zh'));
            }

            res.json({
                total: items.length,
                offset,
                limit,
                items: items.slice(offset, offset + limit).map(it => ({
                    file: it.file,
                    name: cardTitle(it),
                    creator: it.creator,
                    tags: it.tags,
                    size: it.size,
                    frozenAt: it.frozenAt,
                })),
            });
        } catch (err) {
            res.status(500).json({ error: String(err?.message ?? err) });
        }
    });

    /* ---- 封面图 ----
     * 卡片墙走缩略图（200px jpeg，落盘缓存）——冷卡原图平均 600 KB、最大 13 MB，
     * 首屏十几张直接发原图就是「等半天出不来」的根因。
     * full=1 才是原图（预览要看大图）。
     * 顺序：自己缓存的缩略图 → 酒馆已有的头像缩略图（够小就用）→ 现生成 → 实在不行退回原图。 */
    router.get('/thumb', async (req, res) => {
        let file;
        try {
            file = safeName(req.query.file);
        } catch (err) {
            return res.status(400).json({ error: String(err?.message ?? err) });
        }
        try {
            const d = dirsOf(req);
            const v = vaultOf(req);
            const full = req.query.full === '1' || req.query.full === 'true';
            const hotPath = path.join(d.characters, file);
            const coldPath = path.join(v.coldDir, file);
            const src = fs.existsSync(coldPath) ? coldPath : (fs.existsSync(hotPath) ? hotPath : null);

            if (full) {
                if (!src) return res.status(404).json({ error: 'not found' });
                res.setHeader('Cache-Control', 'public, max-age=3600');
                return res.sendFile(path.resolve(src));
            }

            if (!src) return res.status(404).json({ error: 'not found' });

            /* 缩略图命中就用，一天内浏览器也不用再问 */
            const cached = path.join(v.thumbDir, `${file}.jpg`);
            if (fs.existsSync(cached)) {
                res.setHeader('Cache-Control', 'public, max-age=86400');
                res.type('image/jpeg');
                return res.sendFile(path.resolve(cached));
            }

            /* 酒馆自己的头像缩略图（卡进冷库前可能已经生成过）：直接搬过来当缓存 */
            const stThumb = stThumbOf(d, file);
            if (stThumb) {
                try {
                    fs.mkdirSync(v.thumbDir, { recursive: true });
                    fs.copyFileSync(stThumb, cached);
                    res.setHeader('Cache-Control', 'public, max-age=86400');
                    res.type('image/jpeg');
                    return res.sendFile(path.resolve(cached));
                } catch { /* 搬不过来就往下自己生成 */ }
            }

            const made = await buildThumb(file, src, v.thumbDir);
            if (made) {
                res.setHeader('Cache-Control', 'public, max-age=86400');
                res.type('image/jpeg');
                return res.sendFile(path.resolve(made));
            }

            /* 兜底：原图（大，但至少能看见） */
            res.setHeader('Cache-Control', 'public, max-age=3600');
            return res.sendFile(path.resolve(src));
        } catch (err) {
            return res.status(400).json({ error: String(err?.message ?? err) });
        }
    });

    /* ---- 预览：读出一张卡的完整正文（只读，不搬文件、不改索引） ----
     * 冷库优先（预览主要用在这个视图），热库兜底，所以两个库都能点开看。
     * 返回的是挑过的字段，不整包回传 character_book 的条目正文，
     * 免得几千条世界书的卡一次吐几百 KB 到手机上。 */
    router.get('/card', async (req, res) => {
        let file;
        try {
            file = safeName(req.query.file);
        } catch (err) {
            return res.status(400).json({ error: String(err?.message ?? err) });
        }
        try {
            const d = dirsOf(req);
            const v = vaultOf(req);

            const coldPath = path.join(v.coldDir, file);
            const hotPath = path.join(d.characters, file);
            let target = null;
            let source = null;
            if (fs.existsSync(coldPath)) {
                target = coldPath;
                source = 'cold';
            } else if (fs.existsSync(hotPath)) {
                target = hotPath;
                source = 'hot';
            }
            if (!target) return res.status(404).json({ error: '冷库和热库里都没有这张卡' });

            /* 冷库可能在别处被重写（汉化 / 批量整理），正好撞上「写了一半」的窗口时
             * 这里会解析失败。等一下再读一次，比让人看到「读不出」强。 */
            let got = extractCardJson(target);
            if (!got.card) {
                await new Promise(r => setTimeout(r, 120));
                got = extractCardJson(target);
            }
            if (!got.card) return res.status(422).json({ error: got.error || '这张卡解析不出来' });

            const card = got.card;
            const root = card?.data ?? card;
            const book = root?.character_book ?? null;
            const entries = Array.isArray(book?.entries) ? book.entries : [];
            const stat = fs.statSync(target);

            const text = v => (typeof v === 'string' && v.trim() ? v : '');
            const list = v => (Array.isArray(v) ? v.filter(x => typeof x === 'string' && x.trim()) : []);

            const alts = list(root?.alternate_greetings);
            res.json({
                file,
                source,
                size: stat.size,
                mtime: stat.mtimeMs,
                spec: card?.spec ?? null,
                name: text(root?.name) || file.replace(/\.png$/i, ''),
                nickname: text(root?.nickname),
                creator: text(root?.creator) || text(card?.creator),
                version: text(root?.character_version),
                tags: list(root?.tags).slice(0, 60),
                description: text(root?.description),
                personality: text(root?.personality),
                scenario: text(root?.scenario),
                first_mes: text(root?.first_mes),
                mes_example: text(root?.mes_example),
                system_prompt: text(root?.system_prompt),
                post_history_instructions: text(root?.post_history_instructions),
                creator_notes: text(root?.creator_notes),
                /* 备用开场白可能很多很长：只回前 20 条，每条截 6000 字，另给总数 */
                alternate_greetings: alts.slice(0, 20).map(a => a.slice(0, 6000)),
                altTotal: alts.length,
                book: (book && (entries.length || text(book?.name)))
                    ? {
                        name: text(book?.name),
                        entries: entries.length,
                        names: entries
                            .slice(0, 40)
                            .map(e => text(e?.comment) || text(e?.name) || (Array.isArray(e?.keys) ? text(e.keys[0]) : ''))
                            .filter(Boolean),
                    }
                    : null,
            });
        } catch (err) {
            res.status(500).json({ error: String(err?.message ?? err) });
        }
    });

    /* ---- 热 → 冷（存入冷库） ---- */
    router.post('/freeze', (req, res) => {
        try {
            const d = dirsOf(req);
            const v = vaultOf(req);
            const files = Array.isArray(req.body?.files) ? req.body.files : [];
            if (!files.length) return res.status(400).json({ error: '没有指定要存入的卡' });

            const index = readJSON(v.indexFile, {});
            const moved = [];
            const failed = [];

            for (const raw of files) {
                let file;
                try {
                    file = safeName(raw);
                    const src = path.join(d.characters, file);
                    const dst = path.join(v.coldDir, file);
                    if (!fs.existsSync(src)) throw new Error('热库里没有这张卡');
                    if (fs.existsSync(dst)) throw new Error('冷库里已有同名文件，未覆盖');

                    const meta = readCardMeta(src);
                    const size = fs.statSync(src).size;
                    moveFile(src, dst);

                    index[file] = { ...meta, size, frozenAt: Date.now() };
                    appendLog(v, { op: 'freeze', file, name: meta.name, size });
                    moved.push(file);
                } catch (err) {
                    failed.push({ file: String(raw), error: String(err?.message ?? err) });
                }
            }

            writeJSON(v.indexFile, index);
            res.json({ moved, failed });
        } catch (err) {
            res.status(500).json({ error: String(err?.message ?? err) });
        }
    });

    /* ---- 冷 → 热（从冷库取回） ---- */
    router.post('/thaw', (req, res) => {
        try {
            const d = dirsOf(req);
            const v = vaultOf(req);
            const files = Array.isArray(req.body?.files) ? req.body.files : [];
            if (!files.length) return res.status(400).json({ error: '没有指定要取回的卡' });

            const index = readJSON(v.indexFile, {});
            const moved = [];
            const failed = [];

            for (const raw of files) {
                let file;
                try {
                    file = safeName(raw);
                    const src = path.join(v.coldDir, file);
                    const dst = path.join(d.characters, file);
                    if (!fs.existsSync(src)) throw new Error('冷库里没有这张卡');
                    if (fs.existsSync(dst)) throw new Error('热库已有同名卡，未覆盖');

                    moveFile(src, dst);
                    appendLog(v, { op: 'thaw', file, name: index[file]?.name ?? null });
                    delete index[file];
                    moved.push(file);
                } catch (err) {
                    failed.push({ file: String(raw), error: String(err?.message ?? err) });
                }
            }

            writeJSON(v.indexFile, index);
            res.json({ moved, failed });
        } catch (err) {
            res.status(500).json({ error: String(err?.message ?? err) });
        }
    });

    /* ---- 扫描：哪些热卡从来没聊过（用于批量存入冷库） ----
     * 判据与酒馆一致：data/<user>/chats/<角色名>/ 下有没有 .jsonl
     * execute=false 时只返回清单，不搬任何文件。 */
    router.post('/scan-unplayed', (req, res) => {
        try {
            const d = dirsOf(req);
            const v = vaultOf(req);
            const minAgeDays = Math.max(Number(req.body?.minAgeDays) || 0, 0);
            const execute = req.body?.execute === true;
            const cutoff = minAgeDays > 0 ? Date.now() - minAgeDays * 86400000 : Infinity;

            const hot = listPngs(d.characters);
            const candidates = [];
            let playedCount = 0;

            for (const file of hot) {
                const base = file.replace(/\.png$/i, '');
                const chatDir = path.join(d.chats, base);
                let played = false;
                try {
                    played = fs.readdirSync(chatDir).some(x => x.toLowerCase().endsWith('.jsonl'));
                } catch {
                    played = false;
                }
                if (played) { playedCount++; continue; }

                let st;
                try { st = fs.statSync(path.join(d.characters, file)); } catch { continue; }
                if (minAgeDays > 0 && st.mtimeMs > cutoff) continue;
                candidates.push({ file, size: st.size, mtime: st.mtimeMs });
            }

            const bytes = candidates.reduce((s, c) => s + c.size, 0);

            if (!execute) {
                return res.json({
                    dryRun: true,
                    hotTotal: hot.length,
                    played: playedCount,
                    count: candidates.length,
                    bytes,
                    sample: candidates
                        .sort((a, b) => b.size - a.size)
                        .slice(0, 80)
                        .map(c => ({ file: c.file, size: c.size, mtime: c.mtime })),
                });
            }

            const index = readJSON(v.indexFile, {});
            const moved = [];
            const failed = [];
            for (const c of candidates) {
                try {
                    const src = path.join(d.characters, c.file);
                    const dst = path.join(v.coldDir, c.file);
                    if (!fs.existsSync(src)) throw new Error('文件已不存在');
                    if (fs.existsSync(dst)) throw new Error('冷库已有同名文件');
                    const meta = readCardMeta(src);
                    moveFile(src, dst);
                    index[c.file] = { ...meta, size: c.size, frozenAt: Date.now() };
                    moved.push(c.file);
                } catch (err) {
                    failed.push({ file: c.file, error: String(err?.message ?? err) });
                }
            }
            writeJSON(v.indexFile, index);
            appendLog(v, { op: 'freeze-bulk', count: moved.length, bytes, minAgeDays });

            res.json({ dryRun: false, moved: moved.length, failed, bytes });
        } catch (err) {
            res.status(500).json({ error: String(err?.message ?? err) });
        }
    });
}

export async function exit() {
    /* 无后台任务需要收尾 */
}
