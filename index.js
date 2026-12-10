import http from 'http';
import path from 'path';
import { fileURLToPath } from 'url';
import express from 'express';
import multer from 'multer';
import fs from 'fs';
import pino from 'pino';
import {
    default as makeWASocket,
    useMultiFileAuthState,
    DisconnectReason,
    fetchLatestBaileysVersion,
    makeCacheableSignalKeyStore
} from '@whiskeysockets/baileys';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const uploadDir = path.join(__dirname, 'uploads');
const authDir = path.join(__dirname, 'auth_info_baileys');

if (!fs.existsSync(uploadDir)) {
    fs.mkdirSync(uploadDir, { recursive: true });
}

const upload = multer({
    dest: uploadDir,
    limits: { fileSize: 5 * 1024 * 1024 } // 5MB limit
});

let currentPort = parseInt(process.env.PORT, 10) || 5000;
let server = http.createServer(app);

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

let sock = null;
let connectionStatus = 'Disconnected';
let isSending = false;
let isPaused = false;
let isReconnecting = false;
let reconnectAttempts = 0;

let sendStats = {
    sentCount: 0,
    totalInCycle: 0,
    cycle: 0,
    loopMode: true
};

const liveLogs = [];
let logIdCounter = 1;

function pushLog(type, text) {
    const now = new Date();
    const time = now.toTimeString().split(' ')[0];
    const entry = { id: logIdCounter++, time, type, text };
    liveLogs.push(entry);
    if (liveLogs.length > 200) {
        liveLogs.shift();
    }
    const prefixIcon = type === 'success' ? '✅' : type === 'error' ? '❌' : type === 'warn' ? '⚠️' : 'ℹ️';
    console.log(`[${time}] ${prefixIcon} ${text}`);
}

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function attachServerListeners(srv, portToUse) {
    srv.listen(portToUse, () => {
        currentPort = portToUse;
        pushLog('info', `Server active on port ${currentPort}`);
    }).on('error', (err) => {
        pushLog('error', `Port ${portToUse} error: ${err.message}`);
    });
}

attachServerListeners(server, currentPort);

// ================= WHATSAPP CONNECTION =================
async function connectToWhatsApp() {
    if (isReconnecting) return;
    isReconnecting = true;

    try {
        if (sock) {
            try { sock.ev.removeAllListeners(); sock.ws.close(); } catch (_) {}
            sock = null;
        }

        const { state, saveCreds } = await useMultiFileAuthState(authDir);
        const { version } = await fetchLatestBaileysVersion();

        sock = makeWASocket({
            version,
            logger: pino({ level: 'silent' }),
            printQRInTerminal: false,
            auth: {
                creds: state.creds,
                keys: makeCacheableSignalKeyStore(state.keys, pino({ level: 'silent' }))
            },
            browser: ['Ubuntu', 'Chrome', '20.0.04'],
            connectTimeoutMs: 60000,
            keepAliveIntervalMs: 30000,
        });

        sock.ev.on('creds.update', saveCreds);

        sock.ev.on('connection.update', (update) => {
            const { connection, lastDisconnect } = update;

            if (connection === 'close') {
                connectionStatus = 'Disconnected';
                const statusCode = lastDisconnect?.error?.output?.statusCode;
                const loggedOut = statusCode === DisconnectReason.loggedOut;

                if (loggedOut) {
                    pushLog('warn', 'Session logged out. Clearing auth...');
                    isSending = false;
                    try { fs.rmSync(authDir, { recursive: true, force: true }); } catch (_) {}
                    isReconnecting = false;
                    setTimeout(connectToWhatsApp, 2000);
                } else {
                    if (reconnectAttempts < 5) {
                        reconnectAttempts++;
                        pushLog('warn', `Disconnected. Reconnecting (${reconnectAttempts}/5)...`);
                        isReconnecting = false;
                        setTimeout(connectToWhatsApp, 4000);
                    } else {
                        pushLog('error', 'Max reconnect attempts reached. Manual restart needed.');
                        isReconnecting = false;
                    }
                }
            } else if (connection === 'open') {
                connectionStatus = 'Connected';
                isReconnecting = false;
                reconnectAttempts = 0;
                pushLog('success', 'WhatsApp Connected Successfully!');
            }
        });
    } catch (err) {
        isReconnecting = false;
        pushLog('error', `Connection setup failed: ${err.message}`);
        setTimeout(connectToWhatsApp, 4000);
    }
}

connectToWhatsApp();

process.on('unhandledRejection', (reason) => {
    pushLog('error', `Unhandled Rejection: ${reason?.message || reason}`);
});

process.on('uncaughtException', (err) => {
    pushLog('error', `Uncaught Exception: ${err.message}`);
});

// ================= API ROUTES =================
app.get('/api/port', (req, res) => {
    res.json({ port: currentPort });
});

app.post('/api/port', (req, res) => {
    const newPort = parseInt(req.body.port, 10);
    if (!newPort || newPort < 1024 || newPort > 65535) {
        return res.status(400).json({ error: '1024 से 65535 के बीच वैध पोर्ट नंबर डालें।' });
    }

    const oldPort = currentPort;
    currentPort = newPort;
    pushLog('info', `Switching server port from ${oldPort} to ${newPort}...`);

    res.json({
        message: `🔄 पोर्ट ${oldPort} से बदलकर ${newPort} किया जा रहा है।`,
        port: newPort
    });

    server.close(() => {
        server = http.createServer(app);
        attachServerListeners(server, newPort);
    });
});

app.post('/api/pair', async (req, res) => {
    try {
        if (!sock) {
            return res.status(503).json({ error: 'WhatsApp socket अभी तैयार हो रहा है, 2 सेकंड बाद ट्राई करें।' });
        }

        const rawPhone = String(req.body.phone || '');
        const phone = rawPhone.replace(/[^0-9]/g, '');
        if (!phone || phone.length < 8) {
            return res.status(400).json({ error: 'कंट्री कोड के साथ सही नंबर डालें (जैसे 919876543210)।' });
        }

        if (!sock?.authState?.creds?.registered) {
            const code = await sock.requestPairingCode(phone);
            pushLog('info', `Pairing code generated for +${phone}`);
            res.json({ pairingCode: code });
        } else {
            res.json({ message: 'WhatsApp पहले से कनेक्ट है!' });
        }
    } catch (err) {
        pushLog('error', `Pairing code error: ${err.message}`);
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/status', (req, res) => {
    const sinceId = parseInt(req.query.since || '0', 10) || 0;
    const newLogs = liveLogs.filter((item) => item.id > sinceId);
    res.json({
        status: connectionStatus,
        isSending,
        isPaused,
        stats: sendStats,
        logs: newLogs
    });
});

app.post('/api/logs/clear', (req, res) => {
    liveLogs.length = 0;
    pushLog('info', 'Live console cleared.');
    res.json({ ok: true });
});

app.get('/api/groups', async (req, res) => {
    try {
        if (connectionStatus !== 'Connected' || !sock) {
            return res.status(400).json({ error: 'पहले WhatsApp कनेक्ट करें!' });
        }
        const groups = await sock.groupFetchAllParticipating();
        const groupList = Object.values(groups).map((g) => ({
            name: g.subject,
            uid: g.id
        }));
        pushLog('info', `Fetched ${groupList.length} WhatsApp groups.`);
        res.json({ groups: groupList });
    } catch (err) {
        pushLog('error', `Group fetch error: ${err.message}`);
        res.status(500).json({ error: err.message });
    }
});

// ================= SEND MESSAGES (With Ghost Typing, Jitter, Emoji) =================
app.post('/api/send', upload.single('msgFile'), async (req, res) => {
    const filePath = req.file?.path;

    try {
        if (connectionStatus !== 'Connected' || !sock) {
            if (filePath && fs.existsSync(filePath)) fs.unlinkSync(filePath);
            return res.status(400).json({ error: 'पहले WhatsApp कनेक्ट करें!' });
        }

        if (isSending) {
            if (filePath && fs.existsSync(filePath)) fs.unlinkSync(filePath);
            return res.status(400).json({ error: 'एक मैसेज टास्क पहले से चल रहा है! पहले Stop दबाएं।' });
        }

        const targetType = req.body.targetType === 'dm' ? 'dm' : 'group';
        const targetId = String(req.body.targetId || '').trim();
        const prefix = String(req.body.prefix || '').trim();
        const delaySeconds = Math.max(1, parseInt(req.body.delaySeconds, 10) || 3);
        const loopMode = req.body.loopMode === 'true';
        const ghostMode = req.body.ghostMode === 'true';
        const jitterMode = req.body.jitterMode === 'true';
        const emojiSpice = req.body.emojiSpice === 'true';

        if (!filePath || !targetId) {
            if (filePath && fs.existsSync(filePath)) fs.unlinkSync(filePath);
            return res.status(400).json({ error: 'Target ID और .txt फाइल दोनों जरूरी हैं!' });
        }

        let formattedTarget = targetId;
        if (targetType === 'dm' && !formattedTarget.includes('@')) {
            const cleanNum = formattedTarget.replace(/[^0-9]/g, '');
            if (!cleanNum) {
                fs.unlinkSync(filePath);
                return res.status(400).json({ error: 'वैध DM नंबर डालें।' });
            }
            formattedTarget = `${cleanNum}@s.whatsapp.net`;
        } else if (targetType === 'group' && !formattedTarget.includes('@')) {
            formattedTarget = `${formattedTarget}@g.us`;
        }

        const fileContent = fs.readFileSync(filePath, 'utf-8');
        const messages = fileContent
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter((line) => line.length > 0);

        fs.unlinkSync(filePath);

        if (!messages.length) {
            return res.status(400).json({ error: 'TXT फाइल खाली है! कम से कम 1 लाइन लिखें।' });
        }

        isSending = true;
        isPaused = false;
        sendStats = {
            sentCount: 0,
            totalInCycle: messages.length,
            cycle: 1,
            loopMode
        };

        pushLog('info', `Started ${loopMode ? 'NON-STOP LOOP' : 'SINGLE PASS'} | ${messages.length} msgs`);

        res.json({
            message: `🚀 ${messages.length} मैसेज भेजने शुरू कर दिए गए हैं (${loopMode ? 'Loop ON' : 'Single Pass'})!`
        });

        const emojis = ['🔥', '😂', '💀', '😈', '👑', '💯', '🐯'];

        (async () => {
            let cycle = 1;
            try {
                while (isSending) {
                    sendStats.cycle = cycle;
                    if (cycle > 1) {
                        pushLog('info', `🔁 Repeating TXT list — Cycle #${cycle}`);
                    }

                    for (let i = 0; i < messages.length; i++) {
                        if (!isSending) break;
                        while (isPaused) await sleep(1000);
                        if (!isSending) break;

                        if (connectionStatus !== 'Connected' || !sock) {
                            pushLog('warn', 'WhatsApp disconnected mid-run. Waiting...');
                            await sleep(3000);
                            i--;
                            continue;
                        }

                        let finalMessage = prefix ? `${prefix} ${messages[i]}` : messages[i];
                        if (emojiSpice) {
                            finalMessage += ` ${emojis[Math.floor(Math.random() * emojis.length)]}`;
                        }

                        try {
                            if (ghostMode) {
                                await sock.sendPresenceUpdate('composing', formattedTarget);
                                await sleep(1500 + Math.random() * 1000); 
                            }
                            await sock.sendMessage(formattedTarget, { text: finalMessage });
                            sendStats.sentCount += 1;
                            pushLog('success', `[Cycle ${cycle} | ${i + 1}/${messages.length}] → Sent`);
                        } catch (sendErr) {
                            pushLog('error', `[Cycle ${cycle} | ${i + 1}/${messages.length}] Failed: ${sendErr.message}`);
                        }

                        if (!isSending) break;

                        if (i < messages.length - 1 || loopMode) {
                            let waitTime = delaySeconds;
                            if (jitterMode) {
                                const jitter = (Math.random() * 4) - 2;
                                waitTime = Math.max(1, delaySeconds + jitter);
                            }
                            await sleep(waitTime * 1000);
                        }
                    }

                    if (!loopMode || !isSending) {
                        break;
                    }
                    cycle += 1;
                }
            } finally {
                isSending = false;
                isPaused = false;
                pushLog('warn', 'Sender loop stopped / completed.');
            }
        })();
    } catch (err) {
        if (filePath && fs.existsSync(filePath)) {
            try { fs.unlinkSync(filePath); } catch (_) {}
        }
        isSending = false;
        pushLog('error', `Send route error: ${err.message}`);
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/pause', (req, res) => {
    isPaused = true;
    pushLog('warn', 'Sender paused.');
    res.json({ message: '⏸ Paused' });
});

app.post('/api/resume', (req, res) => {
    isPaused = false;
    pushLog('info', 'Sender resumed.');
    res.json({ message: '▶ Resumed' });
});

app.post('/api/stop', (req, res) => {
    isSending = false;
    isPaused = false;
    pushLog('warn', 'Stop requested by user.');
    res.json({ message: '🛑 मैसेज भेजना रोक दिया गया है।' });
});

// ================= FRONTEND (Full UI) =================
app.get('/', (req, res) => {
    res.send(`<!DOCTYPE html>
<html lang="hi">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>⚡ WhatsApp Sender Studio</title>
    <style>
        :root {
            --bg-1: #07090e;
            --bg-2: #0d1322;
            --card: rgba(18, 23, 38, 0.82);
            --card-border: rgba(148, 163, 184, 0.16);
            --accent: #22c55e;
            --accent-glow: rgba(34, 197, 94, 0.35);
            --cyan: #38bdf8;
            --danger: #ef4444;
            --text: #f8fafc;
            --muted: #94a3b8;
        }
        * { box-sizing: border-box; }
        body { margin: 0; padding: 20px; min-height: 100vh; font-family: 'Segoe UI', system-ui, -apple-system, Roboto, sans-serif; color: var(--text); background: radial-gradient(circle at 12% 10%, rgba(34, 197, 94, 0.14), transparent 36%), radial-gradient(circle at 88% 18%, rgba(56, 189, 248, 0.14), transparent 38%), linear-gradient(160deg, var(--bg-1), var(--bg-2)); }
        .container { max-width: 720px; margin: 0 auto; }
        .hero { display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 12px; padding: 18px 20px; border-radius: 16px; background: linear-gradient(135deg, rgba(34, 197, 94, 0.14), rgba(56, 189, 248, 0.1)); border: 1px solid rgba(255, 255, 255, 0.12); backdrop-filter: blur(12px); margin-bottom: 18px; }
        .hero-title h1 { margin: 0; font-size: 1.45rem; letter-spacing: 0.3px; background: linear-gradient(90deg, #4ade80, #38bdf8); -webkit-background-clip: text; -webkit-text-fill-color: transparent; }
        .hero-title p { margin: 4px 0 0; font-size: 0.82rem; color: var(--muted); }
        .pills { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
        .badge { padding: 7px 13px; border-radius: 999px; font-size: 0.78rem; font-weight: 700; display: inline-flex; align-items: center; gap: 6px; }
        .dot { width: 8px; height: 8px; border-radius: 50%; display: inline-block; }
        .badge-disconnected { background: rgba(239, 68, 68, 0.16); color: #fca5a5; border: 1px solid rgba(239, 68, 68, 0.35); }
        .badge-disconnected .dot { background: #ef4444; }
        .badge-connected { background: rgba(34, 197, 94, 0.16); color: #86efac; border: 1px solid rgba(34, 197, 94, 0.4); box-shadow: 0 0 18px rgba(34, 197, 94, 0.2); }
        .badge-connected .dot { background: #22c55e; }
        .badge-running { background: rgba(56, 189, 248, 0.16); color: #7dd3fc; border: 1px solid rgba(56, 189, 248, 0.35); }
        .card { background: var(--card); border: 1px solid var(--card-border); border-radius: 16px; padding: 18px; margin-bottom: 16px; backdrop-filter: blur(10px); box-shadow: 0 10px 30px rgba(0, 0, 0, 0.28); }
        .card h3 { margin: 0 0 10px; font-size: 1.05rem; display: flex; align-items: center; justify-content: space-between; }
        .hint { margin: 0 0 10px; font-size: 0.83rem; color: var(--muted); }
        label { display: block; margin-top: 11px; font-size: 0.84rem; color: #cbd5e1; font-weight: 500; }
        input, select, button { width: 100%; padding: 11px 13px; margin-top: 6px; border-radius: 10px; font-size: 0.94rem; font-family: inherit; }
        input, select { background: rgba(11, 15, 25, 0.85); color: var(--text); border: 1px solid rgba(148, 163, 184, 0.22); transition: border-color 0.2s, box-shadow 0.2s; }
        input:focus, select:focus { outline: none; border-color: var(--accent); box-shadow: 0 0 0 3px rgba(34, 197, 94, 0.15); }
        button { border: none; background: linear-gradient(135deg, #22c55e, #16a34a); color: #051109; font-weight: 700; cursor: pointer; transition: transform 0.12s ease, box-shadow 0.2s ease, opacity 0.2s ease; }
        button:hover { transform: translateY(-1px); box-shadow: 0 6px 20px var(--accent-glow); }
        button:active { transform: translateY(0); }
        .btn-secondary { background: linear-gradient(135deg, #0ea5e9, #0284c7); color: #fff; }
        .btn-secondary:hover { box-shadow: 0 6px 20px rgba(14, 165, 233, 0.35); }
        .btn-stop { background: linear-gradient(135deg, #ef4444, #dc2626); color: #fff; }
        .btn-stop:hover { box-shadow: 0 6px 20px rgba(239, 68, 68, 0.35); }
        .btn-pause { background: linear-gradient(135deg, #f59e0b, #d97706); color: #fff; }
        .btn-pause:hover { box-shadow: 0 6px 20px rgba(245, 158, 11, 0.35); }
        .btn-ghost { width: auto; margin: 0; padding: 5px 11px; font-size: 0.78rem; background: rgba(148, 163, 184, 0.15); color: #e2e8f0; }
        .btn-ghost:hover { box-shadow: none; background: rgba(148, 163, 184, 0.25); }
        .grid-2 { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
        .btn-row { display: grid; grid-template-columns: 2fr 1fr 1fr; gap: 10px; margin-top: 12px; }
        .switch-row { display: flex; align-items: center; justify-content: space-between; margin-top: 12px; padding: 11px 13px; border-radius: 10px; background: rgba(11, 15, 25, 0.75); border: 1px solid rgba(148, 163, 184, 0.18); }
        .switch-row span { font-size: 0.88rem; color: #e2e8f0; }
        .switch-row input[type="checkbox"] { width: 20px; height: 20px; margin: 0; accent-color: var(--accent); cursor: pointer; }
        .result-box { margin-top: 12px; font-size: 1.15rem; font-weight: 800; text-align: center; color: #4ade80; letter-spacing: 1px; }
        .status-text { margin: 10px 0 0; font-size: 0.88rem; color: #86efac; }
        .stats-bar { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; margin-bottom: 10px; }
        .stat-box { background: rgba(11, 15, 25, 0.8); border: 1px solid rgba(148, 163, 184, 0.14); border-radius: 10px; padding: 9px 10px; text-align: center; }
        .stat-box small { display: block; color: var(--muted); font-size: 0.72rem; }
        .stat-box strong { font-size: 1rem; color: #38bdf8; }
        .console-box { background: #06080d; border: 1px solid rgba(56, 189, 248, 0.22); border-radius: 12px; padding: 12px; height: 250px; overflow-y: auto; font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; font-size: 0.8rem; line-height: 1.5; }
        .log-line { margin-bottom: 4px; word-break: break-word; }
        .log-time { color: #64748b; margin-right: 6px; }
        .log-success { color: #4ade80; }
        .log-error { color: #f87171; }
        .log-warn { color: #facc15; }
        .log-info { color: #7dd3fc; }
        .group-list { margin-top: 10px; }
        .group-item { display: flex; justify-content: space-between; align-items: center; gap: 10px; background: rgba(11, 15, 25, 0.75); border: 1px solid rgba(148, 163, 184, 0.16); padding: 10px 12px; border-radius: 10px; margin-top: 8px; font-size: 0.85rem; }
        .group-item small { color: var(--muted); word-break: break-all; }
        .copy-btn { width: auto; margin: 0; padding: 6px 12px; font-size: 0.8rem; }
        @media (max-width: 540px) {
            .grid-2, .btn-row { grid-template-columns: 1fr; }
        }
    </style>
</head>
<body>
    <div class="container">
        <div class="hero">
            <div class="hero-title">
                <h1>⚡ WhatsApp Sender Studio</h1>
                <p>Live Logs • Non-Stop Loop • Pairing • Port & Group Control</p>
            </div>
            <div class="pills">
                <span id="statusBadge" class="badge badge-disconnected">
                    <span class="dot"></span>
                    <span id="statusText">Disconnected</span>
                </span>
                <span id="loopBadge" class="badge badge-running">Idle</span>
            </div>
        </div>

        <div class="card" id="pairCard">
            <h3>📱 Pairing Code Login</h3>
            <p class="hint">बिना QR के नंबर जोड़ने के लिए कंट्री कोड सहित नंबर डालें।</p>
            <input type="text" id="phone" placeholder="जैसे: 919876543210">
            <button onclick="getPairCode()">Get Pairing Code</button>
            <div id="pairResult" class="result-box"></div>
        </div>

        <div class="card">
            <h3>🔌 Server Port Settings</h3>
            <p class="hint">मौजूदा पोर्ट: <strong id="currentPort">Loading...</strong></p>
            <div class="grid-2">
                <input type="number" id="newPortInput" min="1024" max="65535" placeholder="नया पोर्ट (जैसे 5000 या 8080)">
                <button class="btn-secondary" onclick="updatePort()">Change Port</button>
            </div>
            <p id="portMsg" class="status-text"></p>
        </div>

        <div class="card">
            <h3>📋 Fetch Group UIDs</h3>
            <button class="btn-secondary" onclick="fetchGroups()">Load My Groups</button>
            <div id="groupList" class="group-list"></div>
        </div>

        <div class="card">
            <h3>📤 Send Messages (TXT File)</h3>
            <div class="grid-2">
                <div>
                    <label for="targetType">Target Type</label>
                    <select id="targetType">
                        <option value="group">Group (UID)</option>
                        <option value="dm">Personal DM (Number)</option>
                    </select>
                </div>
                <div>
                    <label for="delaySeconds">Delay (Seconds)</label>
                    <input type="number" id="delaySeconds" value="3" min="1">
                </div>
            </div>

            <label for="targetId">Group UID या Phone Number</label>
            <input type="text" id="targetId" placeholder="Group UID या नंबर पेस्ट करें">

            <label for="prefix">Name Prefix (Optional)</label>
            <input type="text" id="prefix" placeholder="जैसे: [Masti Bot]: या @Name">

            <label for="msgFile">Messages (.TXT File — हर लाइन एक मैसेज)</label>
            <input type="file" id="msgFile" accept=".txt">

            <div class="switch-row">
                <span>👻 Ghost Typing (Insaan jaisa feel)</span>
                <input type="checkbox" id="ghostMode" checked>
            </div>
            <div class="switch-row">
                <span>🎲 Human Jitter (Delay me randomness)</span>
                <input type="checkbox" id="jitterMode" checked>
            </div>
            <div class="switch-row">
                <span>✨ Emoji Spice (Random emoji add karega)</span>
                <input type="checkbox" id="emojiSpice" checked>
            </div>
            <div class="switch-row">
                <span>🔁 Non-Stop Loop (Stop दबाने तक चलेगा)</span>
                <input type="checkbox" id="loopMode" checked>
            </div>

            <div class="btn-row">
                <button onclick="startSending()">▶ Start Sending</button>
                <button class="btn-pause" onclick="pauseSending()">⏸ Pause</button>
                <button class="btn-stop" onclick="stopSending()">⏹ Stop</button>
            </div>
            <p id="sendLog" class="status-text"></p>
        </div>

        <div class="card">
            <h3>
                <span>🖥️ Live Console Logs</span>
                <button class="btn-ghost" onclick="clearLogs()">Clear</button>
            </h3>
            <div class="stats-bar">
                <div class="stat-box">
                    <small>Sent Messages</small>
                    <strong id="statSent">0</strong>
                </div>
                <div class="stat-box">
                    <small>Cycle</small>
                    <strong id="statCycle">0</strong>
                </div>
                <div class="stat-box">
                    <small>Mode</small>
                    <strong id="statMode">Loop</strong>
                </div>
            </div>
            <div id="consoleBox" class="console-box"></div>
        </div>
    </div>

    <script>
        let lastLogId = 0;

        async function loadPort() {
            try {
                const res = await fetch('/api/port');
                const data = await res.json();
                document.getElementById('currentPort').innerText = data.port;
            } catch (_) {}
        }

        async function updatePort() {
            const port = document.getElementById('newPortInput').value;
            const msgEl = document.getElementById('portMsg');
            try {
                const res = await fetch('/api/port', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ port })
                });
                const data = await res.json();
                msgEl.innerText = data.message || data.error;
                if (data.port) {
                    document.getElementById('currentPort').innerText = data.port;
                }
            } catch (_) {
                msgEl.innerText = 'पोर्ट बदलते समय एरर आया।';
            }
        }

        function appendLogs(logs) {
            if (!Array.isArray(logs) || !logs.length) return;
            const box = document.getElementById('consoleBox');
            const nearBottom = box.scrollHeight - box.clientHeight - box.scrollTop < 50;

            logs.forEach((item) => {
                lastLogId = Math.max(lastLogId, item.id);
                const div = document.createElement('div');
                div.className = 'log-line log-' + (item.type || 'info');
                div.innerHTML =
                    '<span class="log-time">[' + escapeHtml(item.time) + ']</span>' +
                    '<span>' + escapeHtml(item.text) + '</span>';
                box.appendChild(div);
            });

            if (nearBottom) {
                box.scrollTop = box.scrollHeight;
            }
        }

        async function clearLogs() {
            await fetch('/api/logs/clear', { method: 'POST' });
            document.getElementById('consoleBox').innerHTML = '';
            lastLogId = 0;
        }

        async function pollStatusAndLogs() {
            const badge = document.getElementById('statusBadge');
            const statusText = document.getElementById('statusText');
            const pairCard = document.getElementById('pairCard');
            const loopBadge = document.getElementById('loopBadge');

            try {
                const res = await fetch('/api/status?since=' + lastLogId);
                const data = await res.json();

                statusText.innerText = data.status;
                badge.className = 'badge ' + (data.status === 'Connected' ? 'badge-connected' : 'badge-disconnected');
                pairCard.style.display = data.status === 'Connected' ? 'none' : 'block';
                loopBadge.innerText = data.isPaused ? 'PAUSED' : (data.isSending ? 'Active' : 'Idle');

                document.getElementById('statSent').innerText = data.stats?.sentCount ?? 0;
                document.getElementById('statCycle').innerText = data.stats?.cycle ?? 0;
                document.getElementById('statMode').innerText = data.isPaused ? 'Paused' : (data.stats?.loopMode ? 'Non-Stop' : 'Single');

                appendLogs(data.logs);
            } catch (_) {
                statusText.innerText = 'Reconnecting...';
                badge.className = 'badge badge-disconnected';
            }
        }

        async function getPairCode() {
            const phone = document.getElementById('phone').value;
            const out = document.getElementById('pairResult');
            out.innerText = 'Generating...';
            try {
                const res = await fetch('/api/pair', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ phone })
                });
                const data = await res.json();
                out.innerText = data.pairingCode ? 'Pairing Code: ' + data.pairingCode : (data.message || data.error);
            } catch (err) {
                out.innerText = err.message;
            }
        }

        async function fetchGroups() {
            const listDiv = document.getElementById('groupList');
            listDiv.innerHTML = '<p class="hint">Loading groups...</p>';
            try {
                const res = await fetch('/api/groups');
                const data = await res.json();
                if (data.error) {
                    listDiv.innerHTML = '<p class="status-text">' + escapeHtml(data.error) + '</p>';
                    return;
                }
                if (!data.groups.length) {
                    listDiv.innerHTML = '<p class="hint">कोई ग्रुप नहीं मिला।</p>';
                    return;
                }
                listDiv.innerHTML = data.groups.map((g) =>
                    '<div class="group-item">' +
                        '<div>' +
                            '<strong>' + escapeHtml(g.name || 'Unnamed Group') + '</strong><br>' +
                            '<small>' + escapeHtml(g.uid) + '</small>' +
                        '</div>' +
                        '<button class="copy-btn" onclick="selectGroup(\\'' + escapeAttr(g.uid) + '\\')">Use</button>' +
                    '</div>'
                ).join('');
            } catch (err) {
                listDiv.innerHTML = '<p class="status-text">' + escapeHtml(err.message) + '</p>';
            }
        }

        function selectGroup(uid) {
            document.getElementById('targetType').value = 'group';
            document.getElementById('targetId').value = uid;
        }

        async function startSending() {
            const fileInput = document.getElementById('msgFile');
            const logEl = document.getElementById('sendLog');

            if (!fileInput.files.length) {
                logEl.innerText = 'कृपया पहले एक .txt फाइल चुनें!';
                return;
            }

            const formData = new FormData();
            formData.append('targetType', document.getElementById('targetType').value);
            formData.append('targetId', document.getElementById('targetId').value);
            formData.append('prefix', document.getElementById('prefix').value);
            formData.append('delaySeconds', document.getElementById('delaySeconds').value);
            formData.append('loopMode', document.getElementById('loopMode').checked ? 'true' : 'false');
            formData.append('ghostMode', document.getElementById('ghostMode').checked ? 'true' : 'false');
            formData.append('jitterMode', document.getElementById('jitterMode').checked ? 'true' : 'false');
            formData.append('emojiSpice', document.getElementById('emojiSpice').checked ? 'true' : 'false');
            formData.append('msgFile', fileInput.files[0]);

            try {
                const res = await fetch('/api/send', { method: 'POST', body: formData });
                const data = await res.json();
                logEl.innerText = data.message || data.error;
            } catch (err) {
                logEl.innerText = err.message;
            }
        }

        async function pauseSending() {
            try {
                const res = await fetch('/api/pause', { method: 'POST' });
                const data = await res.json();
                document.getElementById('sendLog').innerText = data.message;
            } catch (err) {
                document.getElementById('sendLog').innerText = err.message;
            }
        }

        async function stopSending() {
            try {
                const res = await fetch('/api/stop', { method: 'POST' });
                const data = await res.json();
                document.getElementById('sendLog').innerText = data.message;
            } catch (err) {
                document.getElementById('sendLog').innerText = err.message;
            }
        }

        function escapeHtml(str) {
            return String(str)
                .replace(/&/g, '&amp;')
                .replace(/</g, '&lt;')
                .replace(/>/g, '&gt;')
                .replace(/"/g, '&quot;');
        }

        function escapeAttr(str) {
            return String(str).replace(/'/g, "\\\\'");
        }

        loadPort();
        pollStatusAndLogs();
        setInterval(pollStatusAndLogs, 1500);
    </script>
</body>
</html>`);
});
