const { Pool } = require('pg');
const fs   = require('fs');
const path = require('path');

const DB_URL = process.env.NEON_DB_URL || process.env.DATABASE_URL;
const pool   = new Pool({ connectionString: DB_URL });

function readJson(file) {
    const p = path.join(__dirname, file);
    if (!fs.existsSync(p)) return [];
    try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return []; }
}
function makeId() { return Date.now().toString(36) + Math.random().toString(36).slice(2,7); }

async function migrate() {
    console.log('Creating tables...');
    await pool.query(`
        CREATE TABLE IF NOT EXISTS notes (
            id TEXT PRIMARY KEY, text TEXT NOT NULL, category TEXT DEFAULT 'love',
            uploader TEXT DEFAULT '', created_at TIMESTAMPTZ DEFAULT NOW()
        );
        CREATE TABLE IF NOT EXISTS memories (
            id TEXT PRIMARY KEY, url TEXT NOT NULL, cloud_id TEXT DEFAULT '',
            caption TEXT DEFAULT '', uploader TEXT DEFAULT '', timestamp TEXT DEFAULT ''
        );
        CREATE TABLE IF NOT EXISTS comments (
            id TEXT PRIMARY KEY, memory_id TEXT NOT NULL, name TEXT NOT NULL,
            text TEXT NOT NULL, timestamp TIMESTAMPTZ DEFAULT NOW(),
            replies JSONB DEFAULT '[]', reactions JSONB DEFAULT '{}'
        );
        CREATE TABLE IF NOT EXISTS subscriptions (
            endpoint TEXT PRIMARY KEY, data JSONB NOT NULL
        );
        CREATE TABLE IF NOT EXISTS vapid (
            id INTEGER PRIMARY KEY DEFAULT 1, public_key TEXT NOT NULL, private_key TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS moods (
            name TEXT PRIMARY KEY, mood TEXT NOT NULL, emoji TEXT NOT NULL,
            color TEXT DEFAULT '#d81b60', set_at TIMESTAMPTZ DEFAULT NOW()
        );
    `);

    // Notes
    const notes = readJson('notes.json');
    console.log(`Migrating ${notes.length} notes...`);
    for (const n of notes) {
        await pool.query(
            `INSERT INTO notes(id,text,category,uploader,created_at) VALUES($1,$2,$3,$4,$5) ON CONFLICT(id) DO NOTHING`,
            [String(n.id), n.text, n.category||'love', n.uploader||'', n.createdAt||new Date().toISOString()]
        );
    }

    // Memories
    const memories = readJson('memories.json');
    console.log(`Migrating ${memories.length} memories...`);
    for (const m of memories) {
        await pool.query(
            `INSERT INTO memories(id,url,cloud_id,caption,uploader,timestamp) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(id) DO NOTHING`,
            [String(m.id), m.url, m.cloudId||'', m.caption||'', m.uploader||'', m.timestamp||'']
        );
    }

    // Comments
    const commentEntries = readJson('comments.json');
    let total = 0;
    for (const entry of commentEntries) {
        for (const c of (entry.comments||[])) {
            await pool.query(
                `INSERT INTO comments(id,memory_id,name,text,timestamp,replies,reactions)
                 VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(id) DO NOTHING`,
                [c.id||makeId(), String(entry.memoryId), c.name, c.text,
                 c.timestamp||new Date().toISOString(),
                 JSON.stringify(c.replies||[]), JSON.stringify(c.reactions||{})]
            );
            total++;
        }
    }
    console.log(`Migrated ${total} comments...`);

    // Moods
    const moods = readJson('moods.json');
    console.log(`Migrating ${moods.length} moods...`);
    for (const m of moods) {
        await pool.query(
            `INSERT INTO moods(name,mood,emoji,color,set_at) VALUES($1,$2,$3,$4,$5) ON CONFLICT(name) DO NOTHING`,
            [m.name, m.mood, m.emoji||'😊', m.color||'#d81b60', m.setAt||new Date().toISOString()]
        );
    }

    // VAPID
    const vapidPath = path.join(__dirname, 'vapid.json');
    if (fs.existsSync(vapidPath)) {
        const v = JSON.parse(fs.readFileSync(vapidPath, 'utf8'));
        await pool.query(
            `INSERT INTO vapid(id,public_key,private_key) VALUES(1,$1,$2) ON CONFLICT(id) DO UPDATE SET public_key=$1,private_key=$2`,
            [v.publicKey, v.privateKey]
        );
        console.log('Migrated VAPID keys...');
    }

    console.log('✅ Migration complete!');
    await pool.end();
}

migrate().catch(e => { console.error('Migration failed:', e); process.exit(1); });
