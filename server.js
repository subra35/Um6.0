const express = require('express');
const path    = require('path');
const webpush = require('web-push');
const { Pool } = require('pg');
const cron    = require('node-cron');
const { GoogleGenAI } = require('@google/genai');

const app  = express();
const PORT = process.env.PORT || 3000;
const STATIC_DIR = path.join(__dirname, '..');
const DB_URL = process.env.NEON_DB_URL || process.env.DATABASE_URL;

if (!DB_URL) { console.error('ERROR: No database URL set (NEON_DB_URL or DATABASE_URL)'); process.exit(1); }

const pool = new Pool({ connectionString: DB_URL });

app.use(express.json());
app.use((req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    if (req.method === 'OPTIONS') return res.sendStatus(200);
    next();
});

// ── DB setup ───────────────────────────────────────────────
async function setupDB() {
    await pool.query(`
        CREATE TABLE IF NOT EXISTS notes (
            id          TEXT PRIMARY KEY,
            text        TEXT NOT NULL,
            category    TEXT DEFAULT 'love',
            uploader    TEXT DEFAULT '',
            created_at  TIMESTAMPTZ DEFAULT NOW()
        );
        CREATE TABLE IF NOT EXISTS memories (
            id          TEXT PRIMARY KEY,
            url         TEXT NOT NULL,
            cloud_id    TEXT DEFAULT '',
            caption     TEXT DEFAULT '',
            uploader    TEXT DEFAULT '',
            timestamp   TEXT DEFAULT ''
        );
        CREATE TABLE IF NOT EXISTS comments (
            id          TEXT PRIMARY KEY,
            memory_id   TEXT NOT NULL,
            name        TEXT NOT NULL,
            text        TEXT NOT NULL,
            timestamp   TIMESTAMPTZ DEFAULT NOW(),
            replies     JSONB DEFAULT '[]',
            reactions   JSONB DEFAULT '{}'
        );
        CREATE TABLE IF NOT EXISTS subscriptions (
            endpoint    TEXT PRIMARY KEY,
            data        JSONB NOT NULL
        );
        CREATE TABLE IF NOT EXISTS vapid (
            id          INTEGER PRIMARY KEY DEFAULT 1,
            public_key  TEXT NOT NULL,
            private_key TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS moods (
            name        TEXT PRIMARY KEY,
            mood        TEXT NOT NULL,
            emoji       TEXT NOT NULL,
            color       TEXT DEFAULT '#d81b60',
            set_at      TIMESTAMPTZ DEFAULT NOW()
        );
        CREATE TABLE IF NOT EXISTS notifications (
            id          TEXT PRIMARY KEY,
            title       TEXT NOT NULL,
            body        TEXT DEFAULT '',
            icon        TEXT DEFAULT '/notif-icon.png',
            tag         TEXT DEFAULT '',
            created_at  TIMESTAMPTZ DEFAULT NOW()
        );
    `);
}

// ── Helpers ────────────────────────────────────────────────
function makeId() {
    return Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}
function todayMidnight() {
    const d = new Date(); d.setHours(0, 0, 0, 0); return d;
}

// ── VAPID ──────────────────────────────────────────────────
let vapidKeys;
async function setupVapid() {
    const r = await pool.query('SELECT public_key, private_key FROM vapid WHERE id=1');
    if (r.rows.length) {
        vapidKeys = { publicKey: r.rows[0].public_key, privateKey: r.rows[0].private_key };
    } else {
        vapidKeys = webpush.generateVAPIDKeys();
        await pool.query('INSERT INTO vapid(id,public_key,private_key) VALUES(1,$1,$2)', [vapidKeys.publicKey, vapidKeys.privateKey]);
    }
    webpush.setVapidDetails('mailto:love@local.app', vapidKeys.publicKey, vapidKeys.privateKey);
}

async function sendPush(payload) {
    const { rows } = await pool.query('SELECT data FROM subscriptions');
    const dead = [];
    for (const row of rows) {
        try { await webpush.sendNotification(row.data, JSON.stringify(payload)); }
        catch (e) { if (e.statusCode === 410 || e.statusCode === 404) dead.push(row.data.endpoint); }
    }
    if (dead.length) await pool.query('DELETE FROM subscriptions WHERE endpoint = ANY($1)', [dead]);
    // Save notification to DB for in-app display
    await pool.query(
        'INSERT INTO notifications(id,title,body,icon,tag) VALUES($1,$2,$3,$4,$5)',
        [makeId(), payload.title || '', payload.body || '', payload.icon || '/notif-icon.png', payload.tag || '']
    );
}

// ── Notifications (in-app) ─────────────────────────────────
app.get('/api/notifications', async (req, res) => {
    const { rows } = await pool.query('SELECT * FROM notifications ORDER BY created_at DESC LIMIT 50');
    res.json(rows.map(r => ({ id: r.id, title: r.title, body: r.body, icon: r.icon, tag: r.tag, createdAt: r.created_at })));
});
app.delete('/api/notifications/:id', async (req, res) => {
    await pool.query('DELETE FROM notifications WHERE id=$1', [req.params.id]);
    res.json({ success: true });
});
app.delete('/api/notifications', async (req, res) => {
    await pool.query('DELETE FROM notifications');
    res.json({ success: true });
});

// ── VAPID key ──────────────────────────────────────────────
app.get('/api/vapid-key', (req, res) => res.json({ publicKey: vapidKeys.publicKey }));

// ── Push subscriptions ─────────────────────────────────────
app.post('/api/push/subscribe', async (req, res) => {
    const sub = req.body;
    if (!sub?.endpoint) return res.status(400).json({ error: 'Invalid subscription' });
    await pool.query('INSERT INTO subscriptions(endpoint,data) VALUES($1,$2) ON CONFLICT(endpoint) DO NOTHING', [sub.endpoint, JSON.stringify(sub)]);
    res.json({ success: true });
});
app.delete('/api/push/subscribe', async (req, res) => {
    await pool.query('DELETE FROM subscriptions WHERE endpoint=$1', [req.body.endpoint]);
    res.json({ success: true });
});
app.post('/api/push/send', async (req, res) => {
    const { title, body } = req.body;
    if (!title && !body) return res.status(400).json({ error: 'title or body required' });
    await sendPush({ title: title || '💌 For My Love', body: body || '', icon: '/notif-icon.png', tag: 'custom-message' });
    res.json({ success: true });
});

// ── Daily Theme ────────────────────────────────────────────
const THEMES = [
    { id:'rose',        name:'Rose Garden',      emoji:'🌹', primary:'#d81b60', secondary:'#f48fb1', bg1:'#fce4ec', bg2:'#f8bbd0', text:'#880e4f' },
    { id:'midnight',    name:'Midnight Romance', emoji:'🌙', primary:'#5e35b1', secondary:'#9575cd', bg1:'#1a0533', bg2:'#2d1b54', text:'#ede7f6' },
    { id:'sunset',      name:'Golden Sunset',    emoji:'🌅', primary:'#e65100', secondary:'#ff8a65', bg1:'#fff3e0', bg2:'#ffe0b2', text:'#bf360c' },
    { id:'lavender',    name:'Lavender Dream',   emoji:'💜', primary:'#7b1fa2', secondary:'#ba68c8', bg1:'#f3e5f5', bg2:'#e1bee7', text:'#4a0072' },
    { id:'ocean',       name:'Ocean Breeze',     emoji:'🌊', primary:'#00838f', secondary:'#4dd0e1', bg1:'#e0f7fa', bg2:'#b2ebf2', text:'#006064' },
    { id:'cherry',      name:'Cherry Blossom',   emoji:'🌸', primary:'#c2185b', secondary:'#f06292', bg1:'#fce4ec', bg2:'#f8bbd0', text:'#880e4f' },
    { id:'forest',      name:'Forest Love',      emoji:'🌿', primary:'#2e7d32', secondary:'#81c784', bg1:'#e8f5e9', bg2:'#c8e6c9', text:'#1b5e20' },
    { id:'aurora',      name:'Arctic Aurora',    emoji:'🌌', primary:'#00695c', secondary:'#4db6ac', bg1:'#0d1b2a', bg2:'#1b2e3c', text:'#b2dfdb' },
    { id:'coral',       name:'Coral Reef',       emoji:'🪸', primary:'#e64a19', secondary:'#ff8a65', bg1:'#fbe9e7', bg2:'#ffccbc', text:'#bf360c' },
    { id:'dustyrose',   name:'Dusty Rose',       emoji:'🥀', primary:'#ad1457', secondary:'#f48fb1', bg1:'#f8e8ee', bg2:'#f0d6e4', text:'#880e4f' },
    { id:'nightsky',    name:'Night Sky',        emoji:'⭐', primary:'#1565c0', secondary:'#64b5f6', bg1:'#0a0e27', bg2:'#0d1635', text:'#e3f2fd' },
    { id:'goldhour',    name:'Golden Hour',      emoji:'✨', primary:'#f9a825', secondary:'#ffd54f', bg1:'#fffde7', bg2:'#fff9c4', text:'#f57f17' },
    { id:'strawberry',  name:'Strawberry Fields',emoji:'🍓', primary:'#c62828', secondary:'#ef9a9a', bg1:'#ffebee', bg2:'#ffcdd2', text:'#b71c1c' },
    { id:'mint',        name:'Mint Serenity',    emoji:'🍃', primary:'#00796b', secondary:'#80cbc4', bg1:'#e0f2f1', bg2:'#b2dfdb', text:'#004d40' },
    { id:'mauve',       name:'Mauve Magic',      emoji:'💫', primary:'#6a1b9a', secondary:'#ce93d8', bg1:'#f3e5f5', bg2:'#e1bee7', text:'#4a148c' },
];
app.get('/api/theme', (req, res) => {
    const now = new Date();
    const dayOfYear = Math.floor((now - new Date(now.getFullYear(), 0, 0)) / 86400000);
    const preview = req.query.preview !== undefined ? parseInt(req.query.preview) : null;
    const idx = (preview !== null && !isNaN(preview)) ? preview % THEMES.length : dayOfYear % THEMES.length;
    res.json({ ...THEMES[idx], allThemes: THEMES.map((t, i) => ({ ...t, index: i })) });
});

// ── Mood Board ─────────────────────────────────────────────
app.get('/api/moods', async (req, res) => {
    const { rows } = await pool.query(
        'SELECT name, mood, emoji, color, set_at FROM moods WHERE set_at >= $1 ORDER BY set_at DESC',
        [todayMidnight()]
    );
    res.json(rows.map(r => ({ name: r.name, mood: r.mood, emoji: r.emoji, color: r.color, setAt: r.set_at })));
});
app.post('/api/moods', async (req, res) => {
    const { name, mood, emoji, color } = req.body;
    if (!name || !mood) return res.status(400).json({ error: 'name and mood required' });
    const { rows } = await pool.query(
        `INSERT INTO moods(name,mood,emoji,color,set_at) VALUES($1,$2,$3,$4,NOW())
         ON CONFLICT(name) DO UPDATE SET mood=$2, emoji=$3, color=$4, set_at=NOW() RETURNING *`,
        [name, mood, emoji || '😊', color || '#d81b60']
    );
    const r = rows[0];
    res.json({ name: r.name, mood: r.mood, emoji: r.emoji, color: r.color, setAt: r.set_at });
    sendPush({ title: `${emoji} ${name} is feeling ${mood}`, body: 'Check the mood board!', icon: '/notif-icon.png', tag: 'mood-update' });
});
app.delete('/api/moods/:name', async (req, res) => {
    await pool.query('DELETE FROM moods WHERE LOWER(name)=LOWER($1)', [req.params.name]);
    res.json({ success: true });
});

// ── Memories ───────────────────────────────────────────────
app.get('/api/memories', async (req, res) => {
    const { rows } = await pool.query('SELECT * FROM memories ORDER BY timestamp ASC');
    res.json(rows.map(r => ({ id: r.id, url: r.url, cloudId: r.cloud_id, caption: r.caption, uploader: r.uploader, timestamp: r.timestamp })));
});
app.post('/api/memories', async (req, res) => {
    const { url, cloudId, caption, timestamp, id, uploader } = req.body;
    if (!url) return res.status(400).json({ error: 'url is required' });
    const memId = String(id || makeId());
    const { rows } = await pool.query(
        'INSERT INTO memories(id,url,cloud_id,caption,uploader,timestamp) VALUES($1,$2,$3,$4,$5,$6) RETURNING *',
        [memId, url, cloudId || '', caption || '', uploader || '', timestamp || '']
    );
    const m = rows[0];
    const out = { id: m.id, url: m.url, cloudId: m.cloud_id, caption: m.caption, uploader: m.uploader, timestamp: m.timestamp };
    res.json(out);
    sendPush({ title: '📸 New Memory Added!', body: `${uploader || 'Someone'} uploaded a new photo`, icon: '/notif-icon.png', tag: 'new-memory' });
});
app.put('/api/memories/:id', async (req, res) => {
    const { caption, uploader } = req.body;
    const { rows } = await pool.query(
        'UPDATE memories SET caption=$1, uploader=COALESCE(NULLIF($2,\'\'),uploader) WHERE id=$3 RETURNING *',
        [caption, uploader, req.params.id]
    );
    if (!rows.length) return res.status(404).json({ error: 'Not found' });
    const m = rows[0];
    res.json({ id: m.id, url: m.url, cloudId: m.cloud_id, caption: m.caption, uploader: m.uploader, timestamp: m.timestamp });
});
app.delete('/api/memories/:id', async (req, res) => {
    await pool.query('DELETE FROM memories WHERE id=$1', [req.params.id]);
    res.json({ success: true });
});

// ── Comments ───────────────────────────────────────────────
app.get('/api/comments/:memoryId', async (req, res) => {
    const { rows } = await pool.query(
        'SELECT * FROM comments WHERE memory_id=$1 ORDER BY timestamp ASC', [req.params.memoryId]
    );
    res.json(rows.map(r => ({ id: r.id, name: r.name, text: r.text, timestamp: r.timestamp, replies: r.replies, reactions: r.reactions })));
});
app.post('/api/comments/:memoryId', async (req, res) => {
    const { name, text } = req.body;
    if (!name || !text) return res.status(400).json({ error: 'name and text required' });
    const { rows } = await pool.query(
        'INSERT INTO comments(id,memory_id,name,text) VALUES($1,$2,$3,$4) RETURNING *',
        [makeId(), req.params.memoryId, name, text]
    );
    const c = rows[0];
    res.json({ id: c.id, name: c.name, text: c.text, timestamp: c.timestamp, replies: c.replies, reactions: c.reactions });
    sendPush({ title: '💬 New Comment!', body: `${name}: ${text}`, icon: '/notif-icon.png', tag: 'new-comment' });
});
app.post('/api/comments/:memoryId/:commentId/reply', async (req, res) => {
    const { name, text } = req.body;
    if (!name || !text) return res.status(400).json({ error: 'name and text required' });
    const { rows } = await pool.query('SELECT replies FROM comments WHERE id=$1', [req.params.commentId]);
    if (!rows.length) return res.status(404).json({ error: 'Comment not found' });
    const replies = [...(rows[0].replies || []), { id: makeId(), name, text, timestamp: new Date().toISOString() }];
    await pool.query('UPDATE comments SET replies=$1 WHERE id=$2', [JSON.stringify(replies), req.params.commentId]);
    res.json(replies[replies.length - 1]);
    sendPush({ title: '↩️ New Reply!', body: `${name}: ${text}`, icon: '/notif-icon.png', tag: 'new-reply' });
});
app.post('/api/comments/:memoryId/:commentId/react', async (req, res) => {
    const { emoji, name } = req.body;
    if (!emoji) return res.status(400).json({ error: 'emoji required' });
    const { rows } = await pool.query('SELECT reactions FROM comments WHERE id=$1', [req.params.commentId]);
    if (!rows.length) return res.status(404).json({ error: 'Comment not found' });
    const reactions = rows[0].reactions || {};
    if (!Array.isArray(reactions[emoji])) reactions[emoji] = [];
    reactions[emoji].push(name || 'Someone');
    await pool.query('UPDATE comments SET reactions=$1 WHERE id=$2', [JSON.stringify(reactions), req.params.commentId]);
    res.json({ reactions });
    sendPush({ title: `${emoji} Reaction!`, body: `${name || 'Someone'} reacted`, icon: '/notif-icon.png', tag: 'new-reaction' });
});

// ── Notes ──────────────────────────────────────────────────
app.get('/api/notes', async (req, res) => {
    const { rows } = await pool.query('SELECT * FROM notes ORDER BY created_at ASC');
    res.json(rows.map(r => ({ id: r.id, text: r.text, category: r.category, uploader: r.uploader, createdAt: r.created_at })));
});
app.post('/api/notes', async (req, res) => {
    const { text, category, uploader } = req.body;
    if (!text) return res.status(400).json({ error: 'text is required' });
    const { rows } = await pool.query(
        'INSERT INTO notes(id,text,category,uploader) VALUES($1,$2,$3,$4) RETURNING *',
        [makeId(), text, category || 'love', uploader || '']
    );
    const n = rows[0];
    res.json({ id: n.id, text: n.text, category: n.category, uploader: n.uploader, createdAt: n.created_at });
    sendPush({ title: '💌 New Love Note!', body: `${uploader || 'Someone'}: "${text.slice(0, 60)}"`, icon: '/notif-icon.png', tag: 'new-note' });
});
app.put('/api/notes/:id', async (req, res) => {
    const { text, category, uploader } = req.body;
    const { rows } = await pool.query(
        'UPDATE notes SET text=$1,category=$2,uploader=COALESCE(NULLIF($3,\'\'),uploader) WHERE id=$4 RETURNING *',
        [text, category, uploader, req.params.id]
    );
    if (!rows.length) return res.status(404).json({ error: 'Not found' });
    const n = rows[0];
    res.json({ id: n.id, text: n.text, category: n.category, uploader: n.uploader, createdAt: n.created_at });
});
app.delete('/api/notes/:id', async (req, res) => {
    await pool.query('DELETE FROM notes WHERE id=$1', [req.params.id]);
    res.json({ success: true });
});

// ── Milestone ──────────────────────────────────────────────
app.post('/api/notify/milestone', async (req, res) => {
    const { days } = req.body;
    sendPush({ title: '🎉 Love Milestone!', body: `You've been together for ${days} days! 💕`, icon: '/notif-icon.png', tag: 'milestone' });
    res.json({ success: true });
});

// ── Download proxy ─────────────────────────────────────────
app.get('/api/download', async (req, res) => {
    const { url, name } = req.query;
    if (!url) return res.status(400).json({ error: 'url required' });
    try {
        const response = await fetch(url);
        if (!response.ok) return res.status(502).json({ error: 'Failed to fetch' });
        res.setHeader('Content-Disposition', `attachment; filename="memory-${name || 'photo'}.jpg"`);
        res.setHeader('Content-Type', response.headers.get('content-type') || 'image/jpeg');
        res.send(Buffer.from(await response.arrayBuffer()));
    } catch { res.status(500).json({ error: 'Download failed' }); }
});

// ── Static ─────────────────────────────────────────────────
app.use(express.static(STATIC_DIR));
app.get('/explore',              (req, res) => res.sendFile(path.join(STATIC_DIR, 'explore', 'index.html')));
app.get('/explore/',             (req, res) => res.sendFile(path.join(STATIC_DIR, 'explore', 'index.html')));
app.get('/explore/memories',     (req, res) => res.sendFile(path.join(STATIC_DIR, 'explore', 'memories', 'index.html')));
app.get('/explore/memories/',    (req, res) => res.sendFile(path.join(STATIC_DIR, 'explore', 'memories', 'index.html')));
app.get('/explore/anniversary',  (req, res) => res.sendFile(path.join(STATIC_DIR, 'explore', 'anniversary', 'index.html')));
app.get('/explore/anniversary/', (req, res) => res.sendFile(path.join(STATIC_DIR, 'explore', 'anniversary', 'index.html')));
app.get('/explore/birthday',     (req, res) => res.sendFile(path.join(STATIC_DIR, 'explore', 'birthday', 'index.html')));
app.get('/explore/birthday/',    (req, res) => res.sendFile(path.join(STATIC_DIR, 'explore', 'birthday', 'index.html')));
app.get('/birthday-cake.html',   (req, res) => res.sendFile(path.join(STATIC_DIR, 'birthday-cake.html')));

// ── AI Shayri ──────────────────────────────────────────────
const SHAYRI_PROMPTS = {
    morning: `Write a romantic shayri for a good morning notification.
Rules: exactly 2-3 lines, under 100 characters per line,
randomly choose language style: Pure Hindi in Devanagari script OR Pure English OR Hinglish (Hindi words in English letters mixed with English),
tone: warm sweet hopeful morning energy,
theme: waking up thinking of her, her smile, starting day with love,
never repeat same shayri, no hashtags no quotes just the shayri,
end with exactly one romantic emoji`,

    afternoon: `Write a romantic shayri for an afternoon notification.
Rules: exactly 2-3 lines, under 100 characters per line,
randomly choose language style: Pure Hindi in Devanagari script OR Pure English OR Hinglish (Hindi words in English letters mixed with English),
tone: missing her, longing, thinking of her mid-day,
theme: her thoughts interrupting busy day, wishing she was here,
never repeat same shayri, no hashtags no quotes just the shayri,
end with exactly one romantic emoji`,

    night: `Write a romantic shayri for a good night notification.
Rules: exactly 2-3 lines, under 100 characters per line,
randomly choose language style: Pure Hindi in Devanagari script OR Pure English OR Hinglish (Hindi words in English letters mixed with English),
tone: deep emotional dreamy end of day love,
theme: dreaming of her, night incomplete without her, sleeping with her in thoughts,
never repeat same shayri, no hashtags no quotes just the shayri,
end with exactly one romantic emoji`
};

async function generateShayriText(prompt) {
    const geminiApiKey = process.env.GEMINI_API_KEY;
    if (!geminiApiKey) throw new Error('GEMINI_API_KEY not set');

    const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${geminiApiKey}`;
    const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: prompt }] }] })
    });
    if (!res.ok) throw new Error(await res.text());
    const data = await res.json();
    return data.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
}

async function sendShayri(time) {
    try {
        const shayri = await generateShayriText(SHAYRI_PROMPTS[time]);
        if (!shayri) throw new Error('Empty shayri returned');
        const titles = { morning: '🌸 Good Morning', afternoon: '☀️ Good Afternoon', night: '🌙 Good Night' };
        await sendPush({
            title: titles[time] || '💕 Shayri for you',
            body: shayri,
            icon: '/notif-icon.png',
            tag: `shayri-${time}`
        });
        console.log(`✅ Shayri sent (${time}): ${shayri.slice(0, 60)}...`);
    } catch (e) {
        console.error('Shayri generation failed:', e.message);
    }
}

// ── Shayri test endpoint ────────────────────────────────────
app.post('/api/shayri/send', async (req, res) => {
    const time = req.body.time || 'morning';
    if (!['morning', 'afternoon', 'night'].includes(time))
        return res.status(400).json({ error: 'time must be morning, afternoon, or night' });
    await sendShayri(time);
    res.json({ success: true });
});

// ── Shayri cron jobs ────────────────────────────────────────
cron.schedule('0 8 * * *',  () => sendShayri('morning'),   { timezone: 'Asia/Kolkata' });
cron.schedule('0 14 * * *', () => sendShayri('afternoon'), { timezone: 'Asia/Kolkata' });
cron.schedule('0 21 * * *', () => sendShayri('night'),     { timezone: 'Asia/Kolkata' });

// ── Start ──────────────────────────────────────────────────
(async () => {
    try {
        await setupDB();
        await setupVapid();
        app.listen(PORT, () => console.log(`✅ Server running on port ${PORT} (Neon DB connected)`));
    } catch (err) {
        console.error('Startup failed:', err);
        process.exit(1);
    }
})();
