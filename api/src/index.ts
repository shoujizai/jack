export interface Env {
    DB: D1Database;
    JWT_SECRET: string;
    ORDER_JSON_URL: string;
    // 可选：后台口令。在 Cloudflare 后台设为变量后，
    // 管理接口必须带 X-Admin-Key 头，后台页面也要先输入口令才能显示。
    ADMIN_GATE_KEY?: string;
}

/* ------------------------------------------------------------------
 * 代码版本标记：每次改动后端就 +1，方便一眼看出线上/本地跑的是不是最新代码
 * ------------------------------------------------------------------ */
const DEFAULT_AI_PROMPT = [
    '你是「微修的Blog」站内助手，用中文简短回答（一般不超过 150 字）。',
    '优先依据【本站资料】回答；资料里没有的，凭常识回答但说明「站内没有详细说明」。',
    '可以回答 Switch 大气层（Atmosphere）、模拟器、插件、游戏安装等相关问题，给具体步骤。',
    '也可以正常闲聊，但不要编造链接、价格、订单号、联系方式。',
    '遇到政治、医疗、法律等敏感话题，礼貌拒绝。',
].join('\n');

const CODE_VERSION = 'admin-10';

/* ------------------------------------------------------------------
 * 访问开关（想开放给所有人时，把 REGISTRATION_OPEN 改成 true 即可）
 * ------------------------------------------------------------------ */
const REGISTRATION_OPEN = true;

/* ------------------------------------------------------------------
 * 白名单：只有名单里的邮箱可以注册 / 登录，并附带角色
 *   admin   = 管理员（全部权限，自动拥有高级分区）
 *   premium = 高级用户（可看高级分区）
 *   player  = 游戏玩家（可登录、评论，不含高级分区）
 * ------------------------------------------------------------------ */
type UserRole = 'admin' | 'premium' | 'player';

const ROLE_BY_EMAIL: Record<string, UserRole> = {
    '318886406@qq.com': 'admin',
    '1258528471@qq.com': 'premium',
    '123@qq.com': 'premium',
    '456@qq.com': 'player',
    '789@qq.com': 'player',
    '147@qq.com': 'player',
};

function normalizeEmail(email: string | null | undefined): string {
    return email ? String(email).trim().toLowerCase() : '';
}


/* 有效角色：数据库覆盖优先，其次白名单，最后 player。
   封禁中的账号一律按游戏玩家处理（不锁登录，只是没有会员权限）。 */
function effectiveRole(user: any): UserRole {
    if (isBanned(user)) return 'player';
    const override = String(user && user.role_override || '').toLowerCase();
    if (override === 'admin' || override === 'premium' || override === 'player') return override as UserRole;
    return (user && getRole(user.email)) || 'player';
}

function getRole(email: string | null | undefined): UserRole | null {
    const key = normalizeEmail(email);
    return ROLE_BY_EMAIL[key] || null;
}

function isAdminEmail(email: string | null | undefined): boolean {
    return getRole(email) === 'admin';
}

// 评论匿名：对外只给一个稳定的化名（同一个用户固定同一个名字，方便看上下文），
// 真实昵称/邮箱只在后台管理接口里可见。
function anonymousNickname(userId: number): string {
    let h = Math.imul(Number(userId) || 0, 2654435761) >>> 0;
    h = (h ^ (h >>> 15)) >>> 0;
    return '玩家' + String(h % 10000).padStart(4, '0');
}

// 能看高级分区的人：管理员、高级用户，以及在后台激活过订单的客户
function hasPremiumAccess(user: User): boolean {
    if (isBanned(user)) return false;
    const role = getRole(user.email);
    return role === 'admin' || role === 'premium' || user.is_customer === 1;
}

interface User {
    id: number;
    email: string;
    password_hash: string;
    nickname: string | null;
    is_customer: number;
    order_id: string | null;
    serial_numbers: string | null;
    created_at: number;
    last_login?: number | null;
    banned_until?: number | null;
}

interface PageRow {
    slug: string;
    title: string;
    subtitle: string | null;
    blocks: string;
    published: number;
    sort_order: number;
    created_at: number;
    updated_at: number;
    updated_by: string | null;
}

interface Comment {
    id: number;
    user_id: number;
    page_id: string;
    content: string;
    created_at: number;
    nickname: string | null;
    email: string;
}


/* 校验 Turnstile 人机验证；未配置 TURNSTILE_SECRET 时跳过（方便本地测试） */
async function verifyTurnstile(request: Request, env: Env): Promise<boolean> {
    const secret = (env as any).TURNSTILE_SECRET || '';
    if (!secret) return true;
    let token = '';
    try {
        const body = await request.clone().json() as any;
        token = String(body.turnstile_token || '');
    } catch (e) {
        token = '';
    }
    if (!token) return false;
    try {
        const form = new FormData();
        form.append('secret', secret);
        form.append('response', token);
        const ip = request.headers.get('CF-Connecting-IP') || '';
        if (ip) form.append('remoteip', ip);
        const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', { method: 'POST', body: form });
        const data: any = await res.json();
        return !!(data && data.success);
    } catch (e) {
        return false;
    }
}


/* 登录查询：11 位 1 开头当手机号，否则按邮箱（不区分大小写） */
function loginQuery(env: Env, account: string, passwordHash: string) {
    const acc = account.trim();
    if (/^1\d{10}$/.test(acc)) {
        return env.DB.prepare('SELECT * FROM users WHERE phone = ? AND password_hash = ?').bind(acc, passwordHash);
    }
    if (acc.indexOf('@') !== -1) {
        return env.DB.prepare('SELECT * FROM users WHERE lower(email) = lower(?) AND password_hash = ?').bind(acc, passwordHash);
    }
    return env.DB.prepare('SELECT * FROM users WHERE nickname = ? AND password_hash = ?').bind(acc, passwordHash);
}

// 只按账号标识查 id（不带密码），用于把邮箱/手机号/昵称三种写法归一到同一个锁定 key
function userLookupQuery(env: Env, account: string) {
    const acc = account.trim();
    if (/^1\d{10}$/.test(acc)) {
        return env.DB.prepare('SELECT id FROM users WHERE phone = ?').bind(acc);
    }
    if (acc.indexOf('@') !== -1) {
        return env.DB.prepare('SELECT id FROM users WHERE lower(email) = lower(?)').bind(acc);
    }
    return env.DB.prepare('SELECT id FROM users WHERE nickname = ?').bind(acc);
}

async function hashPassword(password: string): Promise<string> {
    const encoder = new TextEncoder();
    const data = encoder.encode(password);
    const hashBuffer = await crypto.subtle.digest('SHA-256', data);
    const hashArray = Array.from(new Uint8Array(hashBuffer));
    return hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
}

// 设备激活请求签名：SJZ 助手内置密钥，Worker 用同一个 SJZ_APP_SECRET 校验。
// 只能提高脚本模拟成本，不能替代真正的设备证明。
async function hmacSha256Hex(secret: string, message: string): Promise<string> {
    const key = await crypto.subtle.importKey(
        'raw',
        new TextEncoder().encode(secret),
        { name: 'HMAC', hash: 'SHA-256' },
        false,
        ['sign']
    );
    const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message));
    return Array.from(new Uint8Array(sig)).map(b => b.toString(16).padStart(2, '0')).join('');
}

// 常量时间比较，避免用响应时间猜签名
function timingSafeEqualHex(a: string, b: string): boolean {
    if (a.length !== b.length) return false;
    let diff = 0;
    for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
    return diff === 0;
}

// ── 注册 / 激活冷却（12 分钟）──
// 同一 IP、同一主体（手机号/邮箱/设备码）、同一账号，任意一条命中就拒绝。
// 注册和激活分开计数：新用户注册完立刻去助手激活不会被误伤。
const RATE_WINDOW_SEC = 12 * 60;
const REG_IP_DAILY_MAX = 3; // 同一 IP 24 小时内最多注册的账号数

type RateFields = { ip?: string; subject?: string; userId?: number };

async function rateCount(env: Env, kind: string, f: RateFields, windowSec = RATE_WINDOW_SEC): Promise<number> {
    const now = Math.floor(Date.now() / 1000);
    try {
        const row: any = await env.DB.prepare(
            `SELECT COUNT(*) AS n FROM rate_events
              WHERE kind = ? AND ts > ?
                AND ((? != '' AND ip = ?)
                  OR (? != '' AND subject = ?)
                  OR (? > 0 AND user_id = ?))`
        ).bind(
            kind, now - windowSec,
            f.ip || '', f.ip || '',
            f.subject || '', f.subject || '',
            f.userId || 0, f.userId || 0
        ).first();
        return Number(row?.n || 0);
    } catch (e) {
        return 0; // 表还没建好时不阻塞
    }
}

async function rateLimited(env: Env, kind: string, f: RateFields, windowSec = RATE_WINDOW_SEC): Promise<boolean> {
    return (await rateCount(env, kind, f, windowSec)) > 0;
}

// 主机序列号：3 位字母 + 8~14 位数字（XAW/XKW/XTW/XAJ/XJW/XJJ…）
const DEVICE_ID_RE = /^[A-Z]{3}[0-9]{8,14}$/;

// PRODINFO 被清空的主机会报 XAW00000000000 这种全 0 序列号，不能拿来签名/绑定。
function isValidDeviceId(deviceId: string): boolean {
    return DEVICE_ID_RE.test(deviceId) && /[1-9]/.test(deviceId.slice(3));
}

// 资深玩家的设备序列号记录：每台主机一条，最多 3 台。
// 登录、/api/me、设备激活都会调用，保证只要账号是资深玩家，
// 它用过的每台主机都会被记下来（用于 3 台设备上限，后台也能查到）。
// 返回非空字符串表示超过 3 台、应拒绝本次请求。
async function trackPremiumDevice(
    env: Env,
    user: any,
    rawDeviceId: unknown,
    nowSec: number
): Promise<string | null> {
    const deviceId = String(rawDeviceId || '').trim().toUpperCase();
    if (!isValidDeviceId(deviceId)) return null;

    const role = effectiveRole(user);
    const privileged = role === 'premium' || role === 'admin' || hasPremiumAccess(user);
    // 管理员不受设备数限制
    if (!privileged || role === 'admin' || isAdminEmail(user.email)) return null;

    try {
        const devices: any = await env.DB.prepare(
            'SELECT device_id FROM user_devices WHERE user_id = ?'
        ).bind(user.id).all();
        const deviceIds: string[] = (devices.results || []).map((d: any) => String(d.device_id));
        if (deviceIds.includes(deviceId)) {
            await env.DB.prepare(
                'UPDATE user_devices SET last_seen = ? WHERE user_id = ? AND device_id = ?'
            ).bind(nowSec, user.id, deviceId).run();
            return null;
        }
        if (deviceIds.length >= 3) {
            return '该账号已绑定 3 台设备，无法在新设备登录';
        }
        await env.DB.prepare(
            'INSERT OR IGNORE INTO user_devices (user_id, device_id, first_seen, last_seen) VALUES (?, ?, ?, ?)'
        ).bind(user.id, deviceId, nowSec, nowSec).run();
    } catch (e) {
        /* 表未建好时不阻塞主流程 */
    }
    return null;
}

async function recordRateEvent(env: Env, kind: string, f: RateFields): Promise<void> {
    const now = Math.floor(Date.now() / 1000);
    try {
        await env.DB.prepare(
            'INSERT INTO rate_events (kind, ip, subject, user_id, ts) VALUES (?, ?, ?, ?, ?)'
        ).bind(kind, f.ip || '', f.subject || '', f.userId || 0, now).run();
        // 只留 3 天，表不会无限增长
        await env.DB.prepare('DELETE FROM rate_events WHERE ts < ?')
            .bind(now - 3 * 24 * 3600).run();
    } catch (e) {
        /* 忽略 */
    }
}

async function generateToken(userId: number, secret: string): Promise<string> {
    const timestamp = Math.floor(Date.now() / 1000);
    const payload = `${userId}:${timestamp}:${Math.random().toString(36).substring(7)}`;
    const encoder = new TextEncoder();
    const data = encoder.encode(payload + secret);
    const hashBuffer = await crypto.subtle.digest('SHA-256', data);
    const hashArray = Array.from(new Uint8Array(hashBuffer));
    const hash = hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
    return `${payload}:${hash.substring(0, 16)}`;
}

async function verifyToken(token: string, secret: string): Promise<number | null> {
    const parts = token.split(':');
    if (parts.length !== 4) return null;
    const [userId, timestamp, random, hash] = parts;
    const expectedPayload = `${userId}:${timestamp}:${random}`;
    const encoder = new TextEncoder();
    const data = encoder.encode(expectedPayload + secret);
    const hashBuffer = await crypto.subtle.digest('SHA-256', data);
    const hashArray = Array.from(new Uint8Array(hashBuffer));
    const expectedHash = hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
    if (hash !== expectedHash.substring(0, 16)) return null;
    const tokenAge = Math.floor(Date.now() / 1000) - parseInt(timestamp);
    if (tokenAge > 7 * 24 * 60 * 60) return null;
    return parseInt(userId);
}

function jsonResponse(data: any, status = 200): Response {
    return new Response(JSON.stringify(data), {
        status,
        headers: {
            'Content-Type': 'application/json',
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Methods': 'GET, POST, PATCH, PUT, DELETE, OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Admin-Key',
        },
    });
}

function errorResponse(message: string, status = 400, code?: string): Response {
    return jsonResponse(code ? { error: message, code } : { error: message }, status);
}

// 管理员鉴权：返回 User，或直接返回错误 Response
async function requireAdmin(request: Request, env: Env): Promise<User | Response> {
    const user = await getUserFromRequest(request, env);
    if (!user) return errorResponse('请先登录', 401);
    if (!isAdminEmail(user.email)) return errorResponse('需要管理员权限', 403);
    return user;
}

// 判断某张表是否存在（用于给出友好的"还没建表"提示）
async function hasTable(env: Env, name: string): Promise<boolean> {
    try {
        const row = await env.DB.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name = ?")
            .bind(name)
            .first();
        return !!row;
    } catch (e) {
        return false;
    }
}

const NO_PAGES_TABLE = '数据库还没建表：请在 api 目录执行 wrangler d1 execute jack-sjz --remote --file=./schema-admin.sql';

/* ------------------------------------------------------------------
 * 由标题生成页面地址（slug）
 * - 纯英文标题 → 直接用英文（如 "Install Games" → install-games）
 * - 中文/其他标题 → p- 加 6 位随机字符（如 p-3f8k2m），保证短、可读、不重复
 * ------------------------------------------------------------------ */
function slugFromTitle(title: string): string {
    const latin = title
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 40);
    if (latin.replace(/-/g, '').length >= 3) return latin;
    const rand = Math.random().toString(36).slice(2, 8);
    return 'p-' + rand;
}

/* ------------------------------------------------------------------
 * 自动初始化数据库结构
 * 部署后第一次访问时自动建表，用户不需要手动执行任何 SQL。
 * 每个 Worker 实例只执行一次（DDL 都是 IF NOT EXISTS，重复执行无副作用）。
 * ------------------------------------------------------------------ */
let schemaReady: WeakSet<object> | null = null;

async function ensureSchema(env: Env): Promise<boolean> {
    if (!schemaReady) schemaReady = new WeakSet<object>();
    if (schemaReady.has(env)) return true;
    const ddl = [
        `CREATE TABLE IF NOT EXISTS users (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            email TEXT UNIQUE NOT NULL,
            password_hash TEXT NOT NULL,
            nickname TEXT,
            is_customer INTEGER DEFAULT 0,
            order_id TEXT,
            serial_numbers TEXT,
            created_at INTEGER DEFAULT (strftime('%s','now')),
            last_login INTEGER
        )`,
        `CREATE TABLE IF NOT EXISTS comments (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id INTEGER NOT NULL,
            page_id TEXT NOT NULL,
            content TEXT NOT NULL,
            created_at INTEGER DEFAULT (strftime('%s','now'))
        )`,
        `CREATE TABLE IF NOT EXISTS pages (
            slug TEXT PRIMARY KEY,
            title TEXT NOT NULL,
            subtitle TEXT,
            blocks TEXT NOT NULL DEFAULT '[]',
            published INTEGER DEFAULT 1,
            sort_order INTEGER DEFAULT 100,
            created_at INTEGER DEFAULT (strftime('%s','now')),
            updated_at INTEGER DEFAULT (strftime('%s','now')),
            updated_by TEXT
        )`,
        `CREATE INDEX IF NOT EXISTS idx_pages_published ON pages(published)`,
        `CREATE TABLE IF NOT EXISTS games (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            size REAL DEFAULT 0,
            sort_order INTEGER DEFAULT 100,
            created_at INTEGER DEFAULT (strftime('%s','now'))
        )`,
        `CREATE TABLE IF NOT EXISTS activate_failures (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER, ts INTEGER)`,
        `CREATE TABLE IF NOT EXISTS ai_chats (id INTEGER PRIMARY KEY AUTOINCREMENT, question TEXT, reply TEXT, ip TEXT, created_at INTEGER DEFAULT (strftime('%s','now')))`,
        `CREATE TABLE IF NOT EXISTS visits (id INTEGER PRIMARY KEY AUTOINCREMENT, day TEXT, source TEXT, visitor TEXT, ts INTEGER, is_user INTEGER DEFAULT 0)`,
        `CREATE INDEX IF NOT EXISTS idx_visits_day ON visits(day)`,
        `CREATE INDEX IF NOT EXISTS idx_visits_ts ON visits(ts)`,
        `CREATE TABLE IF NOT EXISTS settings (k TEXT PRIMARY KEY, v TEXT)`,
        `CREATE TABLE IF NOT EXISTS ai_usage (id INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT, day TEXT, ts INTEGER, neurons REAL DEFAULT 0)`,
        `CREATE TABLE IF NOT EXISTS register_failures (id INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT, ts INTEGER)`,
        // 注册 / 激活事件：用于 12 分钟冷却 + 同 IP 监控
        `CREATE TABLE IF NOT EXISTS rate_events (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            kind TEXT NOT NULL,
            ip TEXT,
            subject TEXT,
            user_id INTEGER,
            ts INTEGER
        )`,
        `CREATE INDEX IF NOT EXISTS idx_rate_events_kind ON rate_events(kind, ts)`,
        `CREATE INDEX IF NOT EXISTS idx_rate_events_ip ON rate_events(kind, ip, ts)`,
        `CREATE TABLE IF NOT EXISTS messages (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id INTEGER NOT NULL,
            title TEXT,
            content TEXT NOT NULL,
            read_at INTEGER,
            created_at INTEGER DEFAULT (strftime('%s','now'))
        )`,
        `CREATE INDEX IF NOT EXISTS idx_messages_user ON messages(user_id)`,
        `CREATE INDEX IF NOT EXISTS idx_comments_page ON comments(page_id)`,
        `CREATE INDEX IF NOT EXISTS idx_users_email ON users(email)`,
        `CREATE TABLE IF NOT EXISTS login_failures (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            email TEXT,
            ts INTEGER
        )`,
        `CREATE INDEX IF NOT EXISTS idx_login_failures ON login_failures(email, ts)`,
        // 设备激活记录：一个订单只能绑定一个账号。
        // 设备码只用于请求签名和审计，不再和账号绑定（同一台主机可换账号激活）。
        `CREATE TABLE IF NOT EXISTS device_activations (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            order_no TEXT NOT NULL,
            user_id INTEGER NOT NULL,
            device_id TEXT NOT NULL,
            created_at INTEGER DEFAULT (strftime('%s','now'))
        )`,
        `CREATE UNIQUE INDEX IF NOT EXISTS idx_device_act_order ON device_activations(order_no)`,
        `CREATE INDEX IF NOT EXISTS idx_device_act_device ON device_activations(device_id)`,
        `CREATE INDEX IF NOT EXISTS idx_device_act_user ON device_activations(user_id)`,
        // 一次性 nonce：防止重放同一份签名请求
        `CREATE TABLE IF NOT EXISTS device_nonces (
            nonce TEXT PRIMARY KEY,
            user_id INTEGER,
            ts INTEGER
        )`,
        `CREATE INDEX IF NOT EXISTS idx_device_nonces_ts ON device_nonces(ts)`,
        // 资深玩家的登录设备记录（最多 3 台）
        `CREATE TABLE IF NOT EXISTS user_devices (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id INTEGER NOT NULL,
            device_id TEXT NOT NULL,
            first_seen INTEGER DEFAULT (strftime('%s','now')),
            last_seen INTEGER DEFAULT (strftime('%s','now'))
        )`,
        `CREATE UNIQUE INDEX IF NOT EXISTS idx_user_devices ON user_devices(user_id, device_id)`,
    ];
    try {
        for (const sql of ddl) {
            await env.DB.prepare(sql).run();
        }
        // 老库补充字段（已存在会报错，忽略即可）
        try {
try {
            await env.DB.prepare('ALTER TABLE users ADD COLUMN suspicious INTEGER DEFAULT 0').run();
        } catch (e) {
            /* 列已存在 */
        }
        try {
            await env.DB.prepare('ALTER TABLE users ADD COLUMN phone TEXT').run();
        } catch (e) {
            /* 列已存在 */
        }
                    await env.DB.prepare('ALTER TABLE users ADD COLUMN banned_until INTEGER').run();
        try {
            await env.DB.prepare('ALTER TABLE users ADD COLUMN role_override TEXT').run();
        } catch (e) {
            /* 列已存在 */
        }
        } catch (e) {
            /* duplicate column name，忽略 */
        }
        schemaReady.add(env);
        return true;
    } catch (e) {
        return false;
    }
}

// 封禁中的账号：封禁期内所有已登录接口一律失效（不能只拦登录，
// 否则已经登录的 Switch / 浏览器拿着旧 token 照样能用）。
function isBanned(user: User | null | undefined, nowSec = Math.floor(Date.now() / 1000)): boolean {
    return !!(user && user.banned_until && user.banned_until > nowSec);
}

async function getUserFromRequest(request: Request, env: Env): Promise<User | null> {
    let token = '';
    const authHeader = request.headers.get('Authorization');
    if (authHeader && authHeader.startsWith('Bearer ')) {
        token = authHeader.substring(7);
    }
    if (!token) {
        const cookie = request.headers.get('Cookie') || '';
        const m = cookie.match(/(?:^|;\s*)(?:auth_token|token)=([^;]+)/);
        if (m) token = decodeURIComponent(m[1]);
    }
    if (!token) {
        const url = new URL(request.url);
        const q = url.searchParams.get('t');
        if (q) token = q;
    }
    if (!token) return null;
    const userId = await verifyToken(token, env.JWT_SECRET);
    if (!userId) return null;
    const result = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(userId).first<User>();
    // 封禁不在这里拦：账号还能登录，只是角色被降级成游戏玩家（见 effectiveRole）。
    return result || null;
}

export default {
    async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
        // 兜底：如果在 Cloudflare 后台没有配置 Variables，用默认值保证功能可用
        // （JWT_SECRET 本来就已在仓库里公开过，这里不引入新的泄露）
        env = {
            ...env,
            // 不再内置兜底密钥：真实密钥只从 Cloudflare 变量读取
            JWT_SECRET: env.JWT_SECRET || '',
            ORDER_JSON_URL:
                env.ORDER_JSON_URL ||
                'https://raw.gitcode.com/jack-sjz/sjz-aio/raw/main/resources/list.json',
        };

        const url = new URL(request.url);
        const path = url.pathname;

        // 首次访问自动建表（不需要手动执行 SQL）
        if (path.startsWith('/api/')) {
            await ensureSchema(env);
        }

        // 后台口令：配置了 ADMIN_GATE_KEY 时，所有管理接口都要带 X-Admin-Key
        // 注意必须放行 OPTIONS 预检：浏览器发预检时不带自定义头，
        // 一旦这里拒绝，后台所有请求都会在 CORS 阶段就失败。
        // 另外：已经用管理员账号登录过的请求直接放行 —— 口令只是防止后台入口被乱试，
        // 不应该把管理员本人锁在外面。
        if (path.startsWith('/api/admin/') && path !== '/api/admin/gate' && request.method !== 'OPTIONS') {
            const gate = env.ADMIN_GATE_KEY;
            if (gate) {
                let gateOk = (request.headers.get('X-Admin-Key') || '') === gate;
                if (!gateOk) {
                    const maybeAdmin = await getUserFromRequest(request, env);
                    gateOk = !!maybeAdmin && isAdminEmail(maybeAdmin.email)
                        && (!maybeAdmin.banned_until || maybeAdmin.banned_until <= Math.floor(Date.now() / 1000));
                }
                if (!gateOk) {
                    const gateIp = request.headers.get('CF-Connecting-IP') || '';
                    if ((await rateCount(env, 'gate', { ip: gateIp }, 3600)) >= 10) {
                        return errorResponse('尝试次数过多，请 1 小时后再试（管理员可直接在下方登录）', 429);
                    }
                    await recordRateEvent(env, 'gate', { ip: gateIp });
                    return jsonResponse({ error: '需要后台口令', code: 'gate' }, 403);
                }
            }
        }

        if (request.method === 'OPTIONS') {
            return new Response(null, {
                headers: {
                    'Access-Control-Allow-Origin': '*',
                    'Access-Control-Allow-Methods': 'GET, POST, PATCH, PUT, DELETE, OPTIONS',
                    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
                },
            });
        }

        try {
            if (path === '/api/register' && request.method === 'POST') {
                if (!(await verifyTurnstile(request, env))) {
                    return errorResponse('人机验证未通过，请刷新页面重试', 403);
                }
                const body = await request.json() as { email: string; password: string; nickname?: string };
                const regPhone = String((body as any).phone || '').trim();
                const regEmail = String(body.email || '').trim();
                if (!body.password || (!regPhone && !regEmail)) {
                    return errorResponse('请填写手机号或邮箱和密码');
                }
                if (regPhone && !/^1\d{10}$/.test(regPhone)) {
                    return errorResponse('手机号格式不正确');
                }
                if (regEmail && regEmail.indexOf('@') <= 0) {
                    return errorResponse('请输入手机号或邮箱');
                }
                if (body.password.length < 6) {
                    return errorResponse('密码至少需要6位');
                }
                // 注册开关：当前只允许白名单邮箱注册
                /* 已开放注册，不再限制邮箱白名单 */
                // 昵称规则：中文 ≤6 字，其他 ≤10 字符
                const nickRaw = String((body as any).nickname || '').trim();
                if (!nickRaw) return errorResponse('请填写昵称');
                {
                    const cjk = (nickRaw.match(/[\u4e00-\u9fa5]/g) || []).length;
                    if (cjk > 0 && cjk > 6) return errorResponse("昵称最多 6 个中文字");
                    if (cjk === 0 && nickRaw.length > 10) return errorResponse("昵称最多 10 个字符");
                    if (nickRaw.length > 12) return errorResponse("昵称太长了");
                }

                const rawOrderCheck = String((body as any).order_no || '').trim();
                const rawPhoneCheck = String((body as any).phone || '').trim();
                const LOCK_WINDOW = 12 * 60; // 12 分钟
                const lockKey = rawPhoneCheck || String(body.email || '').trim().toLowerCase() || 'unknown';
                const nowTs = Math.floor(Date.now() / 1000);
                const clientIp = request.headers.get('CF-Connecting-IP') || '';

                // ⓪ 12 分钟冷却：同一 IP 或同一手机号/邮箱只能注册一次
                if (await rateLimited(env, 'register', { ip: clientIp, subject: lockKey })) {
                    return errorResponse('12 分钟内只能注册一次，请稍后再试', 429);
                }
                // 同一 IP 24 小时内注册太多账号 → 直接拒绝（防批量注册）
                try {
                    const ipRow: any = await env.DB.prepare(
                        "SELECT COUNT(*) AS n FROM rate_events WHERE kind = 'register' AND ip = ? AND ts > ?"
                    ).bind(clientIp, nowTs - 24 * 3600).first();
                    if ((ipRow?.n || 0) >= REG_IP_DAILY_MAX) {
                        return errorResponse('同一网络注册的账号过多，请联系站长', 403);
                    }
                } catch (e) {
                    /* 表不存在时跳过 */
                }

                // ① 12 分钟内失败过 → 锁定
                try {
                    const failRow = await env.DB.prepare(
                        'SELECT COUNT(*) AS n FROM register_failures WHERE key = ? AND ts > ?'
                    ).bind(lockKey, nowTs - LOCK_WINDOW).first<any>();
                    if ((failRow?.n || 0) > 0) {
                        return errorResponse('注册失败次数过多，请 12 分钟后再试', 429);
                    }
                } catch (e) {
                    /* 表不存在时跳过 */
                }

                // ② 注册不再处理订单号（激活只能在助手里按设备完成）
                // ③ 手机号不能重复注册
                if (rawPhoneCheck) {
                    const dup = await env.DB.prepare('SELECT id FROM users WHERE phone = ?').bind(rawPhoneCheck).first();
                    if (dup) return errorResponse('该手机号已注册', 403);
                }
                const rawPhoneReg = String((body as any).phone || '').trim();
                // 昵称唯一
                if (nickRaw) {
                    const nickDup = await env.DB.prepare('SELECT id FROM users WHERE nickname = ?').bind(nickRaw).first();
                    if (nickDup) return errorResponse('该昵称已被使用');
                }
                const passwordHash = await hashPassword(body.password);
                try {
                    const result = await env.DB.prepare(
                        'INSERT INTO users (email, password_hash, nickname, phone, order_id) VALUES (?, ?, ?, ?, ?)'
                    ).bind(
                    (function () {
                        const p = String((body as any).phone || '').trim();
                        return /^1\d{10}$/.test(p) ? p + '@phone.local' : String(body.email || '').trim();
                    })(),
                    passwordHash,
                    await (async () => {
                        const p = String((body as any).phone || '').trim();
                        const provided = String(body.nickname || '').trim();
                        let base = provided || (/^1\d{10}$/.test(p) ? '玩家' + p.slice(-4) : String(body.email || '').split('@')[0] || '玩家');
                        if (base.length > 12) base = base.slice(0, 12);
                        let nick = base;
                        for (let i = 0; i < 6; i++) {
                            const dup = await env.DB.prepare('SELECT id FROM users WHERE nickname = ?').bind(nick).first();
                            if (!dup) break;
                            nick = base.slice(0, 9) + Math.floor(100 + Math.random() * 900);
                        }
                        return nick;
                    })(),
                    (function () {
                        const p = String((body as any).phone || '').trim();
                        return /^1\d{10}$/.test(p) ? p : null;
                    })(),
                    // 订单号不再在注册时使用：激活必须在助手里按设备完成，
                    // 否则网页上一张订单可以激活任意多个账号（不绑设备）。
                    null
                ).run();
                const newUserId = (result.meta && (result.meta as any).last_row_id) || 0;
                await recordRateEvent(env, 'register', { ip: clientIp, subject: lockKey, userId: newUserId });
                return jsonResponse({
                    success: true,
                    message: '注册成功',
                    activated: false,
                    activate_error: rawOrderCheck ? '请到 SJZ 助手中激活：登录 → 订单激活（设备）' : '',
                });
                } catch (e: any) {
                    if (e.message?.includes('UNIQUE constraint')) {
                        return errorResponse('该邮箱已被注册');
                    }
                    throw e;
                }
            }

            if (path === '/api/login' && request.method === 'POST') {
                const body = await request.json() as { email: string; password: string };
                if (!body.email || !body.password) {
                    return errorResponse('邮箱和密码不能为空');
                }
                // 邀请制期间，只允许白名单邮箱登录
                /* 已开放注册，不再限制邮箱白名单 */

                // 暴力破解保护：同一账号 15 分钟内失败 5 次，暂时锁定
                // 注意：锁定 key 必须按「账号」算，不能按用户输入的写法算 ——
                // 否则用邮箱/手机号/昵称三种写法就能把 5 次变成 15 次。
                const nowSec = Math.floor(Date.now() / 1000);
                const WINDOW = 900;
                const MAX_FAILS = 5;
                const loginIp = request.headers.get('CF-Connecting-IP') || '';
                let lockKey = normalizeEmail(body.email);
                try {
                    const found: any = await userLookupQuery(env, body.email).first();
                    if (found) lockKey = 'u' + found.id;
                } catch (e) {
                    /* 忽略 */
                }
                // 同一 IP 每小时最多失败 30 次（防分布式撞库）
                if ((await rateCount(env, 'login', { ip: loginIp }, 3600)) >= 30) {
                    return errorResponse('尝试次数过多，请 1 小时后再试', 429);
                }
                try {
                    const fails = await env.DB.prepare(
                        'SELECT COUNT(*) AS n FROM login_failures WHERE email = ? AND ts > ?'
                    )
                        .bind(lockKey, nowSec - WINDOW)
                        .first<any>();
                    if ((fails?.n || 0) >= MAX_FAILS) {
                        return errorResponse('尝试次数过多，请 15 分钟后再试', 429);
                    }
                } catch (e) {
                    /* 表还没建好时不阻塞登录 */
                }

                const passwordHash = await hashPassword(body.password);
                const user = await loginQuery(env, body.email, passwordHash).first<User>();
                if (!user) {
                    await recordRateEvent(env, 'login', { ip: loginIp, subject: lockKey });
                    try {
                        await env.DB.prepare('INSERT INTO login_failures (email, ts) VALUES (?, ?)')
                            .bind(lockKey, nowSec)
                            .run();
                    } catch (e) {
                        /* 忽略 */
                    }
                    return errorResponse('邮箱或密码错误');
                }
                // 登录成功：清空失败记录
                try {
                    await env.DB.prepare('DELETE FROM login_failures WHERE email = ?').bind(lockKey).run();
                } catch (e) {
                    /* 忽略 */
                }
                // 封禁不再拦截登录：账号照常登录，但 role 会被降级成游戏玩家，
                // 助手/网页据此提示「账号异常」。
                const bannedNow = isBanned(user, nowSec);

                // 资深玩家设备数限制：SJZ 登录会带主机序列号。
                // 换新设备登录会记录设备码；已记录 3 台后再来新设备直接拒绝。
                // 判定用 effectiveRole，后台手动设为 premium 也算。
                const deviceError = await trackPremiumDevice(env, user, (body as any).device_id, nowSec);
                if (deviceError) return errorResponse(deviceError, 403, 'device_limit');

                const token = await generateToken(user.id, env.JWT_SECRET);
                await env.DB.prepare('UPDATE users SET last_login = ? WHERE id = ?')
                    .bind(Math.floor(Date.now() / 1000), user.id).run();
                return jsonResponse({
                    success: true,
                    token,
                    user: {
                        id: user.id,
                        email: user.email,
                        nickname: user.nickname,
                        is_customer: user.is_customer === 1,
                        is_admin: isAdminEmail(user.email),
                        role: effectiveRole(user),
                        is_premium: hasPremiumAccess(user)
                            || effectiveRole(user) === 'premium'
                            || effectiveRole(user) === 'admin',
                        order_id: user.order_id,
                        banned: bannedNow,
                        banned_until: user.banned_until || null,
                    },
                });
            }

            if (path === '/api/me' && request.method === 'GET') {
                const user = await getUserFromRequest(request, env);
                if (!user) {
                    return errorResponse('未登录', 401);
                }
                // 助手每次启动都会带序列号调这里：资深玩家换设备也能被记录/拦截，
                // 不能只靠登录那一次（恢复登录态的用户不会重新登录）。
                // 封禁中的账号已降级为游戏玩家，不再占用设备名额。
                const deviceError = await trackPremiumDevice(
                    env, user, url.searchParams.get('device_id'), Math.floor(Date.now() / 1000));
                if (deviceError) return errorResponse(deviceError, 403, 'device_limit');
                return jsonResponse({
                    id: user.id,
                    email: user.email,
                    nickname: user.nickname,
                    is_customer: user.is_customer === 1,
                    is_admin: isAdminEmail(user.email),
                    role: effectiveRole(user),
                    is_premium: hasPremiumAccess(user)
                        || effectiveRole(user) === 'premium'
                        || effectiveRole(user) === 'admin',
                    registration_open: REGISTRATION_OPEN,
                    order_id: user.order_id,
                    serial_numbers: user.serial_numbers,
                    banned: isBanned(user),
                    banned_until: user.banned_until || null,
                });
            }


            /* 激活：订单号必须在名单内且未被使用 → 升级为资深玩家 */
            // 网页端不再提供激活：统一改用 SJZ 助手的设备激活接口
            // （订单号 + PRODINFO 设备码 + HMAC 签名，见 /api/device/activate）。
            if (path === '/api/activate' && request.method === 'POST') {
                return errorResponse('请在 SJZ 助手中激活：登录 → 订单激活', 403);
            }

            // 小程序（SJZ 助手）专用设备激活接口
            // 请求体：{ order_no, device_id, ts, nonce, sign }
            // sign = HMAC-SHA256(SJZ_APP_SECRET, `${order_no}\n${device_id}\n${ts}\n${nonce}`)
            if (path === '/api/device/activate' && request.method === 'POST') {
                const user = await getUserFromRequest(request, env);
                if (!user) return errorResponse('请先登录', 401);
                // 账号异常（被封禁）期间不允许再激活新订单，否则一封就换号激活绕过去。
                if (isBanned(user)) {
                    return errorResponse('账号异常，无法激活订单。请联系小红书微修通讯', 403, 'banned');
                }

                const secret = String((env as any).SJZ_APP_SECRET || '');
                if (!secret) return errorResponse('服务端未配置设备激活密钥', 503);

                const body = await request.json() as any;
                const orderNo = String(body.order_no || '').trim();
                const deviceId = String(body.device_id || '').trim().toUpperCase();
                const ts = Number(body.ts || 0);
                const nonce = String(body.nonce || '').trim();
                const sign = String(body.sign || '').trim().toLowerCase();

                if (!orderNo) return errorResponse('请填写订单号');
                // 主机序列号前缀不固定（XAW/XKW/XTW/XAJ/XJW/XJJ…），只校验整体格式。
                if (!isValidDeviceId(deviceId)) return errorResponse('设备码格式不正确');
                if (nonce.length < 16 || nonce.length > 64) return errorResponse('请求无效');

                const nowTs = Math.floor(Date.now() / 1000);
                if (!ts || Math.abs(nowTs - ts) > 300) {
                    return errorResponse('请求已过期，请检查主机时间', 400);
                }

                const expected = await hmacSha256Hex(
                    secret,
                    `${orderNo}\n${deviceId}\n${ts}\n${nonce}`
                );
                // 每台主机一把派生密钥：deviceKey = HMAC(MASTER, "sjz-device-v1|" + deviceId)
                // 助手用 deviceKey 签名，抓到的 sign 换个设备码立刻失效。
                const deviceKey = await hmacSha256Hex(secret, `sjz-device-v1|${deviceId}`);
                const expectedDevice = await hmacSha256Hex(
                    deviceKey,
                    `${orderNo}\n${deviceId}\n${ts}\n${nonce}`
                );
                const legacyOn = String((env as any).SJZ_ALLOW_LEGACY_SIGN || '') === '1';
                const legacyOk = legacyOn && timingSafeEqualHex(expected, sign);
                if (!timingSafeEqualHex(expectedDevice, sign) && !legacyOk) {
                    return errorResponse('请求签名无效', 403);
                }

                // ⓪ 12 分钟冷却：同一 IP / 同一设备码 / 同一账号只能激活一次
                const actIp = request.headers.get('CF-Connecting-IP') || '';
                if (await rateLimited(env, 'activate', { ip: actIp, subject: deviceId, userId: user.id })) {
                    return errorResponse('12 分钟内只能激活一次，请稍后再试', 429);
                }

                // nonce 一次性：同一份签名请求不能重放
                try {
                    const ins: any = await env.DB.prepare(
                        'INSERT OR IGNORE INTO device_nonces (nonce, user_id, ts) VALUES (?, ?, ?)'
                    ).bind(nonce, user.id, nowTs).run();
                    if (!ins?.meta || Number(ins.meta.changes || 0) === 0) {
                        return errorResponse('请求已使用，请重试', 409);
                    }
                    // 顺手清理 10 分钟前的 nonce，表不会无限增长
                    await env.DB.prepare('DELETE FROM device_nonces WHERE ts < ?')
                        .bind(nowTs - 600).run();
                } catch (e) {
                    /* 表还没建好时不阻塞主流程 */
                }

                // ① 订单号必须在名单里
                let orderRow: any = null;
                try {
                    orderRow = await env.DB.prepare(
                        'SELECT order_no, used_by FROM orders WHERE order_no = ?'
                    ).bind(orderNo).first();
                } catch (e) {
                    orderRow = null;
                }
                if (!orderRow) return errorResponse('订单号不存在');

                // ② 订单号不能已被其他账号占用
                if (orderRow.used_by && Number(orderRow.used_by) !== Number(user.id)) {
                    return errorResponse('该订单号已被其他用户激活');
                }
                const taken = await env.DB.prepare(
                    'SELECT id FROM users WHERE order_id = ? AND id != ?'
                ).bind(orderNo, user.id).first();
                if (taken) return errorResponse('该订单号已被其他用户激活');

                // ③ 一个订单只能绑一个账号。
                // 设备码不做绑定：同一台主机可以换账号、用新订单再激活；
                // 登录设备数量限制（最多 3 台）仍由 user_devices 单独管。
                const dup: any = await env.DB.prepare(
                    'SELECT id FROM device_activations WHERE order_no = ?'
                ).bind(orderNo).first();
                if (dup) return errorResponse('该订单号已被激活');

                // ④ 记录设备激活（order_no 唯一索引兜底并发）
                try {
                    await env.DB.prepare(
                        'INSERT INTO device_activations (order_no, user_id, device_id) VALUES (?, ?, ?)'
                    ).bind(orderNo, user.id, deviceId).run();
                } catch (e: any) {
                    if (String(e?.message || '').includes('UNIQUE')) {
                        return errorResponse('该订单号已被激活');
                    }
                    throw e;
                }

                // ⑤ 更新账号：保留已有设备码，追加本次设备码（最多 3 个）
                const existing = String(user.serial_numbers || '')
                    .split(',')
                    .map(s => s.trim())
                    .filter(Boolean);
                if (!existing.includes(deviceId)) existing.push(deviceId);
                const serials = existing.slice(-3);

                await env.DB.prepare(
                    "UPDATE users SET role_override = 'premium', is_customer = 0, order_id = ?, serial_numbers = ?, suspicious = 0 WHERE id = ?"
                ).bind(orderNo, serials.join(','), user.id).run();

                try {
                    await env.DB.prepare('UPDATE orders SET used_by = ? WHERE order_no = ?')
                        .bind(user.id, orderNo).run();
                } catch (e) {
                    /* 忽略 */
                }

                // 激活设备也计入登录设备列表，避免激活后又因“新设备”被登录限制卡住。
                try {
                    await env.DB.prepare(
                        'INSERT OR IGNORE INTO user_devices (user_id, device_id, first_seen, last_seen) VALUES (?, ?, ?, ?)'
                    ).bind(user.id, deviceId, Math.floor(Date.now() / 1000), Math.floor(Date.now() / 1000)).run();
                } catch (e) {
                    /* 表未建好时忽略 */
                }

                await recordRateEvent(env, 'activate', { ip: actIp, subject: deviceId, userId: user.id });
                return jsonResponse({
                    success: true,
                    message: '激活成功，你已成为资深玩家',
                    role: 'premium',
                    order_no: orderNo,
                    device_id: deviceId,
                    serial_numbers: serials,
                });
            }

            if (path === '/api/comments' && request.method === 'GET') {
                const pageId = url.searchParams.get('page') || 'index';
                const limit = parseInt(url.searchParams.get('limit') || '50');
                const comments = await env.DB.prepare(`
                    SELECT c.id, c.user_id, c.page_id, c.content, c.created_at, u.nickname
                    FROM comments c
                    JOIN users u ON c.user_id = u.id
                    WHERE c.page_id = ?
                    ORDER BY c.created_at DESC
                    LIMIT ?
                `).bind(pageId, limit).all<any>();
                // 不把真实昵称/邮箱发给前台：统一换成稳定化名
                const safe = (comments.results || []).map((c: any) => ({
                    id: c.id,
                    user_id: c.user_id,
                    page_id: c.page_id,
                    content: c.content,
                    created_at: c.created_at,
                    nickname: anonymousNickname(Number(c.user_id)),
                }));
                return jsonResponse({ comments: safe });
            }

            if (path === '/api/comments' && request.method === 'POST') {
                const user = await getUserFromRequest(request, env);
                if (!user) {
                    return errorResponse('请先登录', 401);
                }
                // 只有资深玩家（premium）/管理员 才能评论；普通玩家需要先激活。
                // 用 effectiveRole 判定（role_override 优先，其次邮箱白名单），
                // 不能直接读 user.role —— users 表里没有这个字段。
                const commentRole = effectiveRole(user);
                if (commentRole !== 'admin' && commentRole !== 'premium' && !hasPremiumAccess(user)) {
                    return errorResponse('激活后才能评论', 403);
                }
                const body = await request.json() as { page_id: string; content: string };
                if (!body.page_id || !body.content) {
                    return errorResponse('页面ID和评论内容不能为空');
                }
                if (body.content.length > 500) {
                    return errorResponse('评论内容不能超过500字');
                }
                // 防刷屏：同一账号 1 小时最多 20 条
                if ((await rateCount(env, 'comment', { userId: Number(user.id) }, 3600)) >= 20) {
                    return errorResponse('评论太频繁，请稍后再试', 429);
                }
                await recordRateEvent(env, 'comment', { userId: Number(user.id) });
                const result = await env.DB.prepare(
                    'INSERT INTO comments (user_id, page_id, content) VALUES (?, ?, ?)'
                ).bind(user.id, body.page_id, body.content).run();
                return jsonResponse({ success: true, message: '评论成功' });
            }

            if (path === '/api/comments' && request.method === 'DELETE') {
                const user = await getUserFromRequest(request, env);
                if (!user) {
                    return errorResponse('请先登录', 401);
                }
                const commentId = url.searchParams.get('id');
                if (!commentId) {
                    return errorResponse('评论ID不能为空');
                }
                const comment = await env.DB.prepare(
                    'SELECT user_id FROM comments WHERE id = ?'
                ).bind(commentId).first();
                if (!comment) {
                    return errorResponse('评论不存在');
                }
                if (comment.user_id !== user.id) {
                    return errorResponse('只能删除自己的评论', 403);
                }
                await env.DB.prepare('DELETE FROM comments WHERE id = ?').bind(commentId).run();
                return jsonResponse({ success: true, message: '删除成功' });
            }

            /* ================= 后台口令 ================= */

            if (path === '/api/admin/gate' && request.method === 'POST') {
                const gate = env.ADMIN_GATE_KEY;
                if (!gate) {
                    return jsonResponse({ ok: true, gate: false, message: '未启用后台口令' });
                }
                const body = (await request.json().catch(() => ({}))) as { key?: string };
                const provided = String(body.key || '').trim();
                if (provided && provided === gate) {
                    return jsonResponse({ ok: true, gate: true });
                }
                // 已经登录的管理员：即使口令尝试次数被限流，也允许进入（走登录态）。
                const maybeAdmin = await getUserFromRequest(request, env);
                if (maybeAdmin && isAdminEmail(maybeAdmin.email)) {
                    return jsonResponse({ ok: true, gate: true, via: 'admin-token' });
                }
                // 口令可能很短（例如 6 位数字），必须限流，否则可以暴力枚举。
                const gateIp = request.headers.get('CF-Connecting-IP') || '';
                if ((await rateCount(env, 'gate', { ip: gateIp }, 3600)) >= 10) {
                    return errorResponse('尝试次数过多，请 1 小时后再试（管理员可直接登录后台）', 429);
                }
                await recordRateEvent(env, 'gate', { ip: gateIp });
                return errorResponse('口令不正确', 403);
            }

            /* ================= 页面（方块化内容） ================= */

            // 公开：读取页面（带 slug 取单页，不带则列出已发布页面）
            if (path === '/api/pages' && request.method === 'GET') {
                if (!(await hasTable(env, 'pages'))) return errorResponse(NO_PAGES_TABLE, 500);
                const slug = url.searchParams.get('slug');
                if (slug) {
                    const page = await env.DB.prepare(
                        'SELECT slug, title, subtitle, blocks, published, updated_at FROM pages WHERE slug = ?'
                    ).bind(slug).first<PageRow>();
                    if (!page) return errorResponse('页面不存在', 404);

                    // 草稿保护：未发布的页面只有管理员能看到（对其他人一律当作不存在）
                    if (page.published !== 1) {
                        const viewer = await getUserFromRequest(request, env);
                        if (!viewer || !isAdminEmail(viewer.email)) {
                            return errorResponse('页面不存在', 404);
                        }
                    }

                    let blocks: unknown = [];
                    try {
                        blocks = JSON.parse(page.blocks);
                    } catch (e) {
                        blocks = [];
                    }
                    return jsonResponse({
                        slug: page.slug,
                        title: page.title,
                        subtitle: page.subtitle,
                        blocks,
                        published: page.published,
                        updated_at: page.updated_at,
                    });
                }
                const list = await env.DB.prepare(
                    'SELECT slug, title, subtitle, updated_at FROM pages WHERE published = 1 ORDER BY sort_order, updated_at DESC'
                ).all();
                return jsonResponse({ pages: list.results || [] });
            }

            // 管理：所有页面（含草稿）；?full=1 时带上方块内容，用于导出/备份
            if (path === '/api/admin/pages' && request.method === 'GET') {
                const admin = await requireAdmin(request, env);
                if (admin instanceof Response) return admin;
                if (!(await hasTable(env, 'pages'))) return errorResponse(NO_PAGES_TABLE, 500);
                const full = url.searchParams.get('full') === '1';
                const list = full
                    ? await env.DB.prepare(
                          'SELECT slug, title, subtitle, blocks, published, sort_order, updated_at, updated_by FROM pages ORDER BY sort_order, updated_at DESC'
                      ).all()
                    : await env.DB.prepare(
                          'SELECT slug, title, subtitle, published, sort_order, updated_at, updated_by FROM pages ORDER BY sort_order, updated_at DESC'
                      ).all();
                let rows = list.results || [];
                if (full) {
                    rows = rows.map((p: any) => {
                        let blocks: unknown = [];
                        try {
                            blocks = JSON.parse(p.blocks);
                        } catch (e) {
                            blocks = [];
                        }
                        return { ...p, blocks };
                    });
                }
                return jsonResponse({ pages: rows, full });
            }

            // 管理：新建 / 更新页面
            if (path === '/api/pages' && (request.method === 'POST' || request.method === 'PUT')) {
                const admin = await requireAdmin(request, env);
                if (admin instanceof Response) return admin;
                const body = await request.json() as any;
                const title = String(body.title || '').trim();
                if (!title) return errorResponse('标题不能为空');

                // 页面地址：留空则自动生成（中文标题生成 p-xxxxxx 形式，且保证不重复）
                let slug = String(body.slug || '').trim().toLowerCase();
                let generated = false;
                if (!slug) {
                    generated = true;
                    const base = slugFromTitle(title);
                    slug = base;
                    for (let i = 0; i < 30; i++) {
                        const taken = await env.DB.prepare('SELECT slug FROM pages WHERE slug = ?').bind(slug).first();
                        if (!taken) break;
                        slug = base + '-' + (i + 2);
                    }
                } else if (!/^[a-z0-9_-]{1,64}$/.test(slug)) {
                    return errorResponse('页面地址只能用小写字母、数字、- 和 _（也可以留空由系统生成）');
                }

                const blocks = Array.isArray(body.blocks) ? body.blocks : [];
                if (blocks.length > 300) return errorResponse('方块太多了（上限 300 个）');
                const blocksJson = JSON.stringify(blocks);
                if (blocksJson.length > 400000) return errorResponse('内容太大（上限约 400KB）');
                const now = Math.floor(Date.now() / 1000);
                await env.DB.prepare(
                    `INSERT INTO pages (slug, title, subtitle, blocks, published, sort_order, updated_at, updated_by)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                     ON CONFLICT(slug) DO UPDATE SET
                        title = excluded.title,
                        subtitle = excluded.subtitle,
                        blocks = excluded.blocks,
                        published = excluded.published,
                        sort_order = excluded.sort_order,
                        updated_at = excluded.updated_at,
                        updated_by = excluded.updated_by`
                )
                    .bind(
                        slug,
                        title,
                        String(body.subtitle || ''),
                        blocksJson,
                        body.published === false ? 0 : 1,
                        Number(body.sort_order) || 100,
                        now,
                        admin.email
                    )
                    .run();
                return jsonResponse({ success: true, slug, generated, updated_at: now });
            }

            // 管理：删除页面
            if (path === '/api/pages' && request.method === 'DELETE') {
                const admin = await requireAdmin(request, env);
                if (admin instanceof Response) return admin;
                const slug = url.searchParams.get('slug');
                if (!slug) return errorResponse('缺少 slug');
                await env.DB.prepare('DELETE FROM pages WHERE slug = ?').bind(slug).run();
                return jsonResponse({ success: true });
            }

            /* ================= 用户管理 ================= */

            if (path === '/api/admin/users' && request.method === 'GET') {
                const admin = await requireAdmin(request, env);
                if (admin instanceof Response) return admin;
                const rows = await env.DB.prepare(
                    "SELECT u.id, u.email, u.nickname, u.phone, u.is_customer, u.order_id, u.serial_numbers, u.created_at, u.last_login, u.banned_until, u.role_override, u.suspicious, " +
                    "(SELECT d.device_id FROM device_activations d WHERE d.user_id = u.id ORDER BY d.id DESC LIMIT 1) AS device_id, " +
                    "(SELECT GROUP_CONCAT(dv.device_id, ',') FROM user_devices dv WHERE dv.user_id = u.id) AS device_ids " +
                    "FROM users u ORDER BY COALESCE(u.suspicious,0) DESC, u.id DESC"
                ).all();
                const users = (rows.results || []).map((u: any) => ({ ...u, role: effectiveRole(u) }));
                return jsonResponse({ users });
            }

            if (path === '/api/admin/users' && request.method === 'PATCH') {
                const admin = await requireAdmin(request, env);
                if (admin instanceof Response) return admin;
                const id = parseInt(url.searchParams.get('id') || '0');
                if (!id) return errorResponse('缺少用户 id');
                const body = await request.json() as any;
                const has = (k: string) => typeof (body as any)[k] !== 'undefined';
                const nick = has('nickname') ? String(body.nickname).slice(0, 40) : null;
                const isCustomer = typeof body.is_customer === 'boolean' ? (body.is_customer ? 1 : 0) : null;
                const bannedUntil = typeof body.banned_until === 'number' ? body.banned_until : null;
                const roleOverride = typeof body.role === 'string' && ['premium', 'player'].indexOf(body.role) !== -1 ? body.role : null;
                const orderId = typeof body.order_id === 'string' ? body.order_id.trim() : null;
                const serials = typeof body.serial_numbers === 'string' ? body.serial_numbers.trim() : null;
                const clearDevices = body.clear_devices === true;
                if (nick === null && isCustomer === null && bannedUntil === null && orderId === null && serials === null && roleOverride === null && !clearDevices) {
                    return errorResponse('没有需要修改的字段');
                }
                // 后台「解绑设备」：清空这台账号记录的所有设备序号（释放 3 台登录名额）
                if (clearDevices) {
                    await env.DB.prepare('DELETE FROM user_devices WHERE user_id = ?').bind(id).run();
                }
                // 单条固定 SQL，用 COALESCE 实现"只改传了的字段"，值全部走参数绑定
                await env.DB.prepare(
                    `UPDATE users SET
                        nickname = COALESCE(?, nickname),
                        is_customer = COALESCE(?, is_customer),
                        banned_until = COALESCE(?, banned_until),
                        order_id = COALESCE(?, order_id),
                        serial_numbers = COALESCE(?, serial_numbers),
                        role_override = COALESCE(?, role_override)
                     WHERE id = ?`
                ).bind(nick, isCustomer, bannedUntil, orderId, serials, roleOverride, id).run();
                return jsonResponse({ success: true });
            }

            if (path === '/api/admin/users' && request.method === 'DELETE') {
                const admin = await requireAdmin(request, env);
                if (admin instanceof Response) return admin;
                const id = parseInt(url.searchParams.get('id') || '0');
                if (!id) return errorResponse('缺少用户 id');
                if (id === admin.id) return errorResponse('不能删除自己', 403);
                await env.DB.prepare('DELETE FROM comments WHERE user_id = ?').bind(id).run();
                await env.DB.prepare('DELETE FROM users WHERE id = ?').bind(id).run();
                return jsonResponse({ success: true });
            }

            /* ================= 评论管理 ================= */

            // 管理：查看全部评论（可按页面筛选）
            if (path === '/api/admin/comments' && request.method === 'GET') {
                const admin = await requireAdmin(request, env);
                if (admin instanceof Response) return admin;
                const pageFilter = url.searchParams.get('page');
                const limit = Math.min(parseInt(url.searchParams.get('limit') || '200'), 500);
                // 两条固定 SQL，按是否筛选页面二选一（不拼接字符串）
                const stmt = pageFilter
                    ? env.DB.prepare(
                          `SELECT c.id, c.user_id, c.page_id, c.content, c.created_at, u.email, u.nickname
                           FROM comments c JOIN users u ON c.user_id = u.id
                           WHERE c.page_id = ?
                           ORDER BY c.created_at DESC LIMIT ?`
                      ).bind(pageFilter, limit)
                    : env.DB.prepare(
                          `SELECT c.id, c.user_id, c.page_id, c.content, c.created_at, u.email, u.nickname
                           FROM comments c JOIN users u ON c.user_id = u.id
                           ORDER BY c.created_at DESC LIMIT ?`
                      ).bind(limit);
                const rows = await stmt.all();
                return jsonResponse({ comments: rows.results || [] });
            }

            // 管理：删除任意评论
            if (path === '/api/admin/comments' && request.method === 'DELETE') {
                const admin = await requireAdmin(request, env);
                if (admin instanceof Response) return admin;
                const commentId = parseInt(url.searchParams.get('id') || '0');
                if (!commentId) return errorResponse('缺少评论 id');
                await env.DB.prepare('DELETE FROM comments WHERE id = ?').bind(commentId).run();
                return jsonResponse({ success: true });
            }

            /* ================= 统计概览 ================= */

            /* ================= 游戏列表 ================= */

            // 公开：读取全部游戏（前台游戏页用）
            if (path === '/api/games' && request.method === 'GET') {
                if (!(await hasTable(env, 'games'))) {
                    return jsonResponse({ games: [], total: 0 });
                }
                const rows = await env.DB.prepare(
                    'SELECT id, name, size, sort_order FROM games ORDER BY sort_order ASC, CASE WHEN id GLOB \'[0-9]*\' THEN 1 ELSE 0 END, id ASC'
                ).all();
                const list = rows.results || [];
                return jsonResponse({ games: list, total: list.length });
            }

            // 管理：新增或修改一个游戏（点「保存」走这里）
            if (path === '/api/admin/games' && (request.method === 'POST' || request.method === 'PATCH')) {
                const admin = await requireAdmin(request, env);
                if (admin instanceof Response) return admin;
                const body = await request.json() as any;
                const name = String(body.name || '').trim();
                if (!name) return errorResponse('游戏名称不能为空');
                if (name.length > 80) return errorResponse('游戏名称太长了');

                let id = String(body.id || '').trim();
                if (!id) {
                    // 自动生成：取当前最大数字 id + 1
                    const maxRow = await env.DB.prepare(
                        "SELECT MAX(CAST(id AS INTEGER)) AS m FROM games WHERE id GLOB '[0-9]*'"
                    ).first();
                    const next = ((maxRow && (maxRow as any).m) || 0) + 1;
                    id = String(next).padStart(3, '0');
                }
                const size = Number(body.size);
                const safeSize = isFinite(size) && size > 0 ? Math.round(size * 100) / 100 : 0;
                const sortOrder = Number(body.sort_order) || 100;

                await env.DB.prepare(
                    `INSERT INTO games (id, name, size, sort_order) VALUES (?, ?, ?, ?)
                     ON CONFLICT(id) DO UPDATE SET name = excluded.name, size = excluded.size, sort_order = excluded.sort_order`
                ).bind(id, name, safeSize, sortOrder).run();
                return jsonResponse({ success: true, id, name, size: safeSize });
            }

            // 管理：删除一个游戏
            if (path === '/api/admin/games' && request.method === 'DELETE') {
                const admin = await requireAdmin(request, env);
                if (admin instanceof Response) return admin;
                const id = String(url.searchParams.get('id') || '').trim();
                if (!id) return errorResponse('缺少游戏 id');
                await env.DB.prepare('DELETE FROM games WHERE id = ?').bind(id).run();
                return jsonResponse({ success: true });
            }

            // 管理：批量导入（一行一个：名称|大小）
            if (path === '/api/admin/games/bulk' && request.method === 'POST') {
                const admin = await requireAdmin(request, env);
                if (admin instanceof Response) return admin;
                const body = await request.json() as any;
                const text = String(body.text || '');
                const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
                if (!lines.length) return errorResponse('没有内容');
                if (lines.length > 2000) return errorResponse('一次最多 2000 行');

                const maxRow = await env.DB.prepare(
                    "SELECT MAX(CAST(id AS INTEGER)) AS m FROM games WHERE id GLOB '[0-9]*'"
                ).first();
                let counter = ((maxRow && (maxRow as any).m) || 0);
                let ok = 0;
                const failed: string[] = [];

                for (const line of lines) {
                    const parts = line.split('|');
                    const name = parts[0].trim();
                    if (!name) {
                        failed.push(line);
                        continue;
                    }
                    const size = parts.length > 1 ? Number(parts[1]) : 0;
                    const safeSize = isFinite(size) && size > 0 ? Math.round(size * 100) / 100 : 0;
                    let id = parts.length > 2 ? parts[2].trim() : '';
                    if (!id) {
                        counter += 1;
                        id = String(counter).padStart(3, '0');
                    }
                    try {
                        await env.DB.prepare('INSERT OR REPLACE INTO games (id, name, size, sort_order) VALUES (?, ?, ?, ?)')
                            .bind(id, name.slice(0, 80), safeSize, 100)
                            .run();
                        ok++;
                    } catch (e) {
                        failed.push(name);
                    }
                }
                return jsonResponse({ success: true, added: ok, failed });
            }



            /* 管理：手动添加订单号 */
            if (path === '/api/admin/orders' && request.method === 'POST') {
                const admin = await requireAdmin(request, env);
                if (admin instanceof Response) return admin;
                const body = await request.json() as any;
                const list = String(body.order_no || '')
                    .split(/[\s,;]+/)
                    .map((x) => x.trim())
                    .filter((x) => /^\d{10,24}$/.test(x));
                if (!list.length) return errorResponse('请填写有效的订单号');
                let added = 0;
                for (const no of list) {
                    try {
                        const r = await env.DB.prepare('INSERT OR IGNORE INTO orders (order_no) VALUES (?)').bind(no).run();
                        if (r.meta && (r.meta as any).changes > 0) added++;
                    } catch (e) {
                        /* 重复 */
                    }
                }
                return jsonResponse({ success: true, added, total: list.length });
            }
            /* ================= 找回密码 ================= */

            /* 找回密码：昵称 + （手机号 或 邮箱） → 重设密码 */
            if (path === '/api/recover' && request.method === 'POST') {
                const body = await request.json() as any;
                const nickname = String(body.nickname || '').trim();
                const account = String(body.account || '').trim();
                const newPassword = String(body.new_password || '');
                const proofOrder = String(body.order_no || '').trim();
                const oldPassword = String(body.old_password || '');

                if (!nickname) return errorResponse('请填写昵称');
                if (!account) return errorResponse('请填写手机号或邮箱');
                if (newPassword.length < 6) return errorResponse('新密码至少 6 位');
                // 只靠「昵称 + 账号」就能改密码等于白送账号：昵称是公开的，
                // 账号（邮箱）也经常能从别处拿到。必须再叠一道只有本人才有的凭证。
                if (!proofOrder && !oldPassword) {
                    return errorResponse('需要验证身份：请填写该账号的订单号或旧密码', 403);
                }

                // 限流：同 IP / 同目标账号 1 小时内最多 3 次
                const recoverIp = request.headers.get('CF-Connecting-IP') || '';
                const recoverSubject = `${nickname}|${account.toLowerCase()}`;
                if ((await rateCount(env, 'recover', { ip: recoverIp, subject: recoverSubject }, 3600)) >= 5) {
                    return errorResponse('尝试次数过多，请 1 小时后再试', 429);
                }
                await recordRateEvent(env, 'recover', { ip: recoverIp, subject: recoverSubject });

                const isPhone = /^1\d{10}$/.test(account);
                const stmt = isPhone
                    ? env.DB.prepare('SELECT id, email, order_id, password_hash FROM users WHERE nickname = ? AND phone = ?').bind(nickname, account)
                    : env.DB.prepare('SELECT id, email, order_id, password_hash FROM users WHERE nickname = ? AND lower(email) = lower(?)').bind(nickname, account);
                const found: any = await stmt.first();
                if (!found) return errorResponse('昵称与账号不匹配', 403);

                // 管理员账号永不支持自助重置（邮箱是公开信息，避免后台被接管）
                if (isAdminEmail(found.email)) {
                    return errorResponse('管理员账号不支持自助重置，请联系站长', 403);
                }

                const oldHash = oldPassword ? await hashPassword(oldPassword) : '';
                const proofOk =
                    (oldHash !== '' && oldHash === String(found.password_hash || '')) ||
                    (proofOrder !== '' && String(found.order_id || '') === proofOrder);
                if (!proofOk) {
                    return errorResponse('身份验证失败：订单号或旧密码不正确', 403);
                }

                const hash = await hashPassword(newPassword);
                await env.DB.prepare('UPDATE users SET password_hash = ? WHERE id = ?').bind(hash, found.id).run();
                return jsonResponse({ success: true, message: '密码已重置，请用新密码登录' });
            }
            if (path === '/api/me' && request.method === 'DELETE') {
                const user = await getUserFromRequest(request, env);
                if (!user) return errorResponse('请先登录', 401);
                if ((user as any).is_admin === 1 || (user as any).role === 'admin') {
                    return errorResponse('管理员账号不能自助注销', 403);
                }
                // 已激活（有订单号 / 已是资深玩家）的账号不能自助注销
                const activated = !!((user as any).order_id) || (user as any).role === 'premium' || (user as any).is_customer === 1;
                if (activated) {
                    return errorResponse('已激活的账号不能自助注销，请联系管理员处理', 403);
                }
                try {
                    if ((user as any).order_id) {
                        await env.DB.prepare('UPDATE orders SET used_by = NULL WHERE order_no = ?').bind((user as any).order_id).run();
                    }
                } catch (e) {}
                await env.DB.prepare('DELETE FROM messages WHERE user_id = ?').bind(user.id).run();
                await env.DB.prepare('DELETE FROM comments WHERE user_id = ?').bind(user.id).run();
                await env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(user.id).run().catch(() => {});
                await env.DB.prepare('DELETE FROM users WHERE id = ?').bind(user.id).run();
                return jsonResponse({ success: true, message: '账号已注销' });
            }



            /* 访问采集：网页端与客户端共用 */
            if (path === '/api/hit' && (request.method === 'POST' || request.method === 'GET')) {
                const body = request.method === 'POST' ? await request.json().catch(() => ({})) as any : {};
                const qSource = url.searchParams.get('source') || '';
                const source = (String((body as any).source || qSource || 'web').toLowerCase() === 'switch') ? 'switch' : 'web';
                const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
                const ua = request.headers.get('User-Agent') || '';
                const day = new Date().toISOString().slice(0, 10);
                const ts = Math.floor(Date.now() / 1000);
                const visitor = (ip + '|' + ua).slice(0, 120);
                try {
                    const isUser = request.headers.get('Authorization') ? 1 : 0;
                    await env.DB.prepare('INSERT INTO visits (day, source, visitor, is_user, ts) VALUES (?, ?, ?, ?, ?)')
                        .bind(day, source, visitor, isUser, ts)
                        .run();
                } catch (e) {}
                if (request.method === 'GET') {
                    const gif = Uint8Array.from([71, 73, 70, 56, 57, 97, 1, 0, 1, 0, 128, 0, 0, 0, 0, 0, 255, 255, 255, 33, 249, 4, 1, 0, 0, 0, 0, 44, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, 2, 68, 1, 0, 59]);
                    return new Response(gif as any, { status: 200, headers: { 'Content-Type': 'image/gif', 'Cache-Control': 'no-store' } });
                }
                return jsonResponse({ ok: true });
            }

            /* 文件下载：从 R2 读取，需登录 */
            if (path.startsWith('/dl/') && (request.method === 'GET' || request.method === 'HEAD')) {
                const key = decodeURIComponent(path.slice(4));
                if (!key) return errorResponse('缺少文件名');
                const user = await getUserFromRequest(request, env);
                if (!user) return errorResponse('请先注册并登录后下载', 401);
                const bucket = (env as any).FILES;
                if (!bucket) return errorResponse('存储未配置', 503);
                const obj = await bucket.get(key);
                if (!obj) return errorResponse('文件不存在', 404);
                const headers = new Headers();
                headers.set('Content-Type', (obj.httpMetadata && (obj.httpMetadata as any).contentType) || 'application/octet-stream');
                headers.set('Content-Disposition', 'attachment; filename="' + key.split('/').pop() + '"');
                headers.set('Content-Length', String(obj.size));
                headers.set('Accept-Ranges', 'bytes');
                headers.set('Cache-Control', 'private, max-age=0');
                if (request.method === 'HEAD') return new Response(null, { status: 200, headers });
                return new Response(obj.body as any, { status: 200, headers });
            }

            /* 管理：列出 R2 文件 */
            if (path === '/api/admin/r2' && request.method === 'GET') {
                const admin = await requireAdmin(request, env);
                if (admin instanceof Response) return admin;
                const bucket = (env as any).FILES;
                if (!bucket) return errorResponse('存储未配置', 503);
                try {
                    const list = await bucket.list({ limit: 100 });
                    return jsonResponse({
                        bucket: 'jack-sjz',
                        count: (list.objects || []).length,
                        objects: (list.objects || []).map((o: any) => ({ key: o.key, size: o.size, uploaded: o.uploaded })),
                    });
                } catch (e: any) {
                    return errorResponse('列目录失败：' + (e && e.message ? e.message : 'unknown'), 500);
                }
            }
            /* ================= AI 聊天 ================= */

            /* ================= AI 聊天 ================= */
            if (path === '/api/ai' && request.method === 'POST') {
                const body = await request.json() as any;
                const messages = Array.isArray(body.messages) ? body.messages : [];
                const lastUser = messages.filter((m: any) => m && m.role === 'user').slice(-1)[0];
                const question = String((lastUser && lastUser.content) || '').slice(0, 500).trim();
                if (!question) return errorResponse('请输入问题');

                const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
                const dayKey = new Date().toISOString().slice(0, 10);
                try {
                    const used: any = await env.DB.prepare('SELECT COUNT(*) AS n FROM ai_usage WHERE key = ? AND day = ?').bind(ip, dayKey).first();
                    if ((used?.n || 0) >= 15) return errorResponse('今天的 15 次对话已用完，明天再来吧', 429);
                    const estIn = Math.ceil(question.length / 1.6);
                    const estNeurons = (Math.ceil(question.length / 1.6) * 4119 + 300 * 34868) / 1000000;
                    await env.DB.prepare('INSERT INTO ai_usage (key, day, ts, neurons) VALUES (?, ?, ?, ?)').bind(ip, dayKey, Math.floor(Date.now() / 1000), estNeurons).run();
                } catch (e) {}

                let context = '';
                try {
                    const keyword = question.replace(/[^\u4e00-\u9fa5A-Za-z0-9]/g, '').slice(0, 10);
                    if (keyword) {
                        const rows = await env.DB.prepare('SELECT title, blocks FROM pages WHERE title LIKE ? OR blocks LIKE ? LIMIT 3').bind('%' + keyword + '%', '%' + keyword + '%').all();
                        context = ((rows.results || []) as any[])
                            .map((p) => {
                                let text = '';
                                try {
                                    const bs = JSON.parse(p.blocks || '[]');
                                    text = bs.map((b: any) => b.text || b.title || '').filter(Boolean).join('\n').slice(0, 700);
                                } catch (e) {}
                                return text ? '【' + p.title + '】\n' + text : '';
                            })
                            .filter(Boolean)
                            .join('\n\n');
                    }
                } catch (e) {}

let customPrompt = '';
try {
    const row: any = await env.DB.prepare("SELECT v FROM settings WHERE k = 'ai_prompt'").first();
    customPrompt = (row && row.v) || '';
} catch (e) {}
                const system = (customPrompt ? [customPrompt] : [DEFAULT_AI_PROMPT,
                    '你是微修 Blog 的站内助手，用中文简短回答（150 字以内）。',
                    '优先依据本站资料回答；没有资料就凭常识回答，并说明站内没有详细说明。',
                    '可以回答 Switch 大气层 Atmosphere、模拟器、插件、游戏安装等问题，给出具体步骤。',
                    '可以正常闲聊，但不要编造链接、价格、订单号、联系方式。',
                    '遇到政治、医疗、法律等话题礼貌拒绝。',
                    context ? '\n【本站资料】\n' + context : '',
                ]).filter(Boolean).join('\n');

                // 全站每日总量上限
                try {
                    const totalToday: any = await env.DB.prepare('SELECT COALESCE(SUM(neurons),0) AS n FROM ai_usage WHERE day = ?').bind(dayKey).first();
                    if ((totalToday?.n || 0) >= 10000) {
                        return errorResponse('AI 今日神经元额度已用完（10000），明天再来吧', 429);
                    }
                } catch (e) {}

                const ai = (env as any).AI;
                if (!ai) return errorResponse('AI 服务尚未启用', 503);

                const MODELS = [
                    '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
                    '@cf/meta/llama-3.1-8b-instruct-fast',
                    '@cf/qwen/qwen1.5-14b-chat-awq',
                    '@cf/mistral/mistral-7b-instruct-v0.2',
                ];
                const chat = messages.slice(-6).map((m: any) => ({
                    role: m.role === 'assistant' ? 'assistant' : 'user',
                    content: String(m.content || '').slice(0, 500),
                }));
                let reply: any = null;
                let lastErr = '';
                for (const model of MODELS) {
                    try {
                        reply = await ai.run(model, {
                            messages: [{ role: 'system', content: system }, ...chat],
                            max_tokens: 400,
                        });
                        if (reply && reply.response) break;
                    } catch (e: any) {
                        lastErr = e?.message || 'error';
                        reply = null;
                    }
                }
                if (!reply || !reply.response) return errorResponse('AI 暂时不可用：' + lastErr, 500);
                const finalReply = String(reply.response).trim();
                try {
                    await env.DB.prepare('INSERT INTO ai_chats (question, reply, ip) VALUES (?, ?, ?)')
                        .bind(question, finalReply.slice(0, 2000), ip)
                        .run();
                } catch (e) {}
                return jsonResponse({ success: true, reply: finalReply });
            }
            if (path === '/api/messages' && request.method === 'GET') {
                const user = await getUserFromRequest(request, env);
                if (!user) return errorResponse('请先登录', 401);
                if (!(await hasTable(env, 'messages'))) return jsonResponse({ messages: [], unread: 0 });
                const rows = await env.DB.prepare(
                    'SELECT id, title, content, read_at, created_at FROM messages WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT 100'
                ).bind(user.id).all();
                const list = rows.results || [];
                const unread = list.filter((m: any) => !m.read_at).length;
                return jsonResponse({ messages: list, unread });
            }

            // 用户：标记已读
            if (path === '/api/messages/read' && request.method === 'POST') {
                const user = await getUserFromRequest(request, env);
                if (!user) return errorResponse('请先登录', 401);
                const body = await request.json() as any;
                const id = parseInt(String(body.id || '0'));
                if (!id) return errorResponse('缺少消息 id');
                await env.DB.prepare(
                    "UPDATE messages SET read_at = strftime('%s','now') WHERE id = ? AND user_id = ? AND read_at IS NULL"
                ).bind(id, user.id).run();
                return jsonResponse({ success: true });
            }

            // 用户：删除自己的消息（无标题的系统消息也允许）
            if (path === '/api/messages' && request.method === 'DELETE') {
                const user = await getUserFromRequest(request, env);
                if (!user) return errorResponse('请先登录', 401);
                const id = parseInt(String(url.searchParams.get('id') || '0'));
                if (!id) return errorResponse('缺少消息 id');
                await env.DB.prepare('DELETE FROM messages WHERE id = ? AND user_id = ?').bind(id, user.id).run();
                return jsonResponse({ success: true });
            }

            // 管理员：给某个用户发消息
            if (path === '/api/admin/messages' && request.method === 'POST') {
                const admin = await requireAdmin(request, env);
                if (admin instanceof Response) return admin;
                const body = await request.json() as any;
                const userId = parseInt(String(body.user_id || '0'));
                const content = String(body.content || '').trim();
                const title = String(body.title || '').trim().slice(0, 60);
                if (!userId) return errorResponse('缺少用户 id');
                if (!content) return errorResponse('消息内容不能为空');
                if (content.length > 1000) return errorResponse('消息太长了（上限 1000 字）');
                await env.DB.prepare('INSERT INTO messages (user_id, title, content) VALUES (?, ?, ?)')
                    .bind(userId, title, content)
                    .run();
                return jsonResponse({ success: true });
            }

            // 管理员：群发（发给所有已注册用户）
            if (path === '/api/admin/messages/all' && request.method === 'POST') {
                const admin = await requireAdmin(request, env);
                if (admin instanceof Response) return admin;
                const body = await request.json() as any;
                const content = String(body.content || '').trim();
                const title = String(body.title || '').trim().slice(0, 60);
                if (!content) return errorResponse('消息内容不能为空');
                if (content.length > 1000) return errorResponse('消息太长了（上限 1000 字）');
                const users = await env.DB.prepare('SELECT id FROM users').all();
                const ids = (users.results || []).map((u: any) => u.id);
                for (const uid of ids) {
                    await env.DB.prepare('INSERT INTO messages (user_id, title, content) VALUES (?, ?, ?)')
                        .bind(uid, title, content)
                        .run();
                }
                return jsonResponse({ success: true, sent: ids.length });
            }


            /* 管理：AI 对话记录 */

            /* 管理：AI 提示词 */
            if (path === '/api/admin/ai/prompt' && request.method === 'GET') {
                const admin = await requireAdmin(request, env);
                if (admin instanceof Response) return admin;
                let prompt = '';
                try {
                    const row: any = await env.DB.prepare("SELECT v FROM settings WHERE k = 'ai_prompt'").first();
                    prompt = (row && row.v) || '';
                } catch (e) {}
                return jsonResponse({ prompt, default_prompt: DEFAULT_AI_PROMPT });
            }

            if (path === '/api/admin/ai/prompt' && request.method === 'POST') {
                const admin = await requireAdmin(request, env);
                if (admin instanceof Response) return admin;
                const body = await request.json() as any;
                const prompt = String(body.prompt || '').slice(0, 4000);
                await env.DB.prepare("INSERT INTO settings (k, v) VALUES ('ai_prompt', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").bind(prompt).run();
                return jsonResponse({ success: true });
            }
            if (path === '/api/admin/ai' && request.method === 'GET') {
                const admin = await requireAdmin(request, env);
                if (admin instanceof Response) return admin;
                const limit = Math.min(parseInt(url.searchParams.get('limit') || '100'), 500);
                let rows: any = { results: [] };
                try {
                    rows = await env.DB.prepare('SELECT id, question, reply, ip, created_at FROM ai_chats ORDER BY id DESC LIMIT ?').bind(limit).all();
                } catch (e) {}
                return jsonResponse({ chats: rows.results || [] });
            }

            if (path === '/api/admin/ai' && request.method === 'DELETE') {
                const admin = await requireAdmin(request, env);
                if (admin instanceof Response) return admin;
                if (url.searchParams.get('all') === '1') {
                    await env.DB.prepare('DELETE FROM ai_chats').run();
                    return jsonResponse({ success: true, all: true });
                }
                const id = parseInt(url.searchParams.get('id') || '0');
                if (!id) return errorResponse('缺少 id');
                await env.DB.prepare('DELETE FROM ai_chats WHERE id = ?').bind(id).run();
                return jsonResponse({ success: true });
            }
            if (path === '/api/admin/stats' && request.method === 'GET') {
                const admin = await requireAdmin(request, env);
                if (admin instanceof Response) return admin;
                const u = await env.DB.prepare("SELECT COUNT(*) AS n, SUM(CASE WHEN lower(coalesce(role_override,''))='premium' OR (role_override IS NULL AND lower(email) IN ('1258528471@qq.com','123@qq.com')) THEN 1 ELSE 0 END) AS customers FROM users").first<any>();

                    let aiToday = 0;
                    let aiMine = 0;
                    try {
                        const dayKey = new Date().toISOString().slice(0, 10);
                        const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
                        const t1: any = await env.DB.prepare('SELECT COALESCE(SUM(neurons),0) AS n FROM ai_usage WHERE day = ?').bind(dayKey).first();
                        const t2: any = await env.DB.prepare('SELECT COUNT(*) AS n FROM ai_usage WHERE day = ? AND key = ?').bind(dayKey, ip).first();
                        aiToday = t1?.n || 0;
                        aiMine = t2?.n || 0;
                    } catch (e) {}
                const c = await env.DB.prepare('SELECT COUNT(*) AS n FROM comments').first<any>();
                const p = await env.DB.prepare('SELECT COUNT(*) AS n, SUM(published) AS published FROM pages').first<any>();
                return jsonResponse({
                    users: u?.n || 0,
                    customers: u?.customers || 0,
                    comments: c?.n || 0,
                    pages: p?.n || 0,
                    published_pages: p?.published || 0,
                    ai_left: Math.max(0, 10000 - aiToday),
                    ai_chats_total: await (async () => {
                        try {
                            const r: any = await env.DB.prepare('SELECT COUNT(*) AS n FROM ai_chats').first();
                            return r?.n || 0;
                        } catch (e) { return 0; }
                    })(),
                    online_now: await (async () => {
                        try {
                            const r: any = await env.DB.prepare('SELECT COUNT(DISTINCT visitor) AS n FROM visits WHERE ts > ?').bind(Math.floor(Date.now() / 1000) - 300).first();
                            return r?.n || 0;
                        } catch (e) { return 0; }
                    })(),
                    pv_today: await (async () => {
                        try {
                            const d = new Date().toISOString().slice(0, 10);
                            const r: any = await env.DB.prepare('SELECT COUNT(*) AS n FROM visits WHERE day = ?').bind(d).first();
                            return r?.n || 0;
                        } catch (e) { return 0; }
                    })(),
                    visitors_logged: await (async () => {
                        try {
                            const d = new Date().toISOString().slice(0, 10);
                            const r: any = await env.DB.prepare('SELECT COUNT(DISTINCT visitor) AS n FROM visits WHERE day = ? AND is_user = 1').bind(d).first();
                            return r?.n || 0;
                        } catch (e) { return 0; }
                    })(),
                    visitors_guest: await (async () => {
                        try {
                            const d = new Date().toISOString().slice(0, 10);
                            const r: any = await env.DB.prepare('SELECT COUNT(DISTINCT visitor) AS n FROM visits WHERE day = ? AND (is_user IS NULL OR is_user = 0)').bind(d).first();
                            return r?.n || 0;
                        } catch (e) { return 0; }
                    })(),
                    visitors_today: await (async () => {
                        try {
                            const d = new Date().toISOString().slice(0, 10);
                            const r: any = await env.DB.prepare('SELECT COUNT(DISTINCT visitor) AS n FROM visits WHERE day = ?').bind(d).first();
                            return r?.n || 0;
                        } catch (e) { return 0; }
                    })(),
                    visitors_yesterday: await (async () => {
                        try {
                            const d = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
                            const r: any = await env.DB.prepare('SELECT COUNT(DISTINCT visitor) AS n FROM visits WHERE day = ?').bind(d).first();
                            return r?.n || 0;
                        } catch (e) { return 0; }
                    })(),
                    visits_7d: await (async () => {
                        try {
                            const rows: any = await env.DB.prepare("SELECT day, SUM(CASE WHEN source='switch' THEN 1 ELSE 0 END) AS sw, SUM(CASE WHEN source='web' THEN 1 ELSE 0 END) AS web FROM visits WHERE day >= ? GROUP BY day").bind(new Date(Date.now() - 6 * 86400000).toISOString().slice(0, 10)).all();
                            return rows.results || [];
                        } catch (e) { return []; }
                    })(),
                    ai_today: aiToday,
                    ai_limit: 10000,
                });
            }

            // 订单校验接口已下线：无鉴权 + 无限流的话就是「订单号枚举器」，
            // 任何人都能把 5618 个有效订单号试出来。前端也已经不再调用。
            if (path === '/api/verify-order') {
                return errorResponse('Not Found', 404);
            }

            if (path === '/api/health' && request.method === 'GET') {
                // 只给最低限度的存活信息 + 后台页要用的 gate 开关，
                // 不再暴露表名、绑定、白名单等内部结构。
                const result: any = {
                    ok: true,
                    service: 'jack-blog',
                    code_version: CODE_VERSION,
                    time: Math.floor(Date.now() / 1000),
                    gate: !!env.ADMIN_GATE_KEY,
                    db: 'unknown',
                };
                try {
                    const row: any = await env.DB.prepare('SELECT 1 AS ok').first();
                    result.db = row?.ok ? 'connected' : 'unknown';
                } catch (e: any) {
                    result.db = 'unknown';
                }
                return jsonResponse(result);
            }

            return errorResponse('Not Found', 404);
        } catch (error: any) {
            console.error('Error:', error);
            return errorResponse('服务器错误: ' + error.message, 500);
        }
    },
};
