require('dotenv').config();
const express = require('express');
const cors = require('cors');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { execFile } = require('child_process');

const app = express();

const CONFIG = {
    nodeEnv: process.env.NODE_ENV || 'development',
    host: process.env.HOST || '0.0.0.0',
    port: parseInt(process.env.PORT || '4000', 10),
    corsOrigin: process.env.CORS_ORIGIN || '*',
    geminiApiKey: process.env.GEMINI_API_KEY || '',
    geminiTextModel: process.env.GEMINI_TEXT_MODEL || 'gemini-3.5-flash-lite',
    geminiTtsModel: process.env.GEMINI_TTS_MODEL || 'gemini-2.5-flash-preview-tts',
    videoProvider: (process.env.VIDEO_PROVIDER || '').toLowerCase(),
    videoApiKey: process.env.VIDEO_API_KEY || '',
    ffmpegPath: process.env.FFMPEG_PATH || 'ffmpeg'
};

const VOICE_PROFILES = {
    'min-khant': { name: 'ကိုမင်းခန့် (Pro Narrator)', ttsVoiceName: 'Charon', stylePrompt: 'Speak clearly in a calm, authoritative, professional male Burmese narrator voice' },
    'htet-aung': { name: 'ကိုထက်အောင် (Commercial Ad)', ttsVoiceName: 'Fenrir', stylePrompt: 'Speak in an energetic, persuasive, upbeat male Burmese commercial voice' },
    'kyaw-zin': { name: 'ဦးကျော်ဇင် (Deep Documentary)', ttsVoiceName: 'Algenib', stylePrompt: 'Speak in a deep, resonant, dramatic male Burmese documentary voice' },
    'thiha': { name: 'ကိုသီဟ (Friendly Story)', ttsVoiceName: 'Orus', stylePrompt: 'Speak in a warm, friendly, conversational male Burmese storyteller voice' }
};

app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use(cors({ origin: CONFIG.corsOrigin === '*' ? true : CONFIG.corsOrigin.split(',').map(s => s.trim()), methods: ['GET', 'POST', 'OPTIONS'], allowedHeaders: ['Content-Type', 'Authorization'] }));
app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('X-XSS-Protection', '1; mode=block');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
});
app.use(express.json({ limit: '5mb' }));

const rateBuckets = new Map();
setInterval(() => {
    const now = Date.now();
    for (const [ip, entry] of rateBuckets.entries()) {
        if (now - entry.start > 60 * 1000) rateBuckets.delete(ip);
    }
}, 5 * 60 * 1000).unref();

app.use('/api/', (req, res, next) => {
    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    const now = Date.now();
    let entry = rateBuckets.get(ip);
    if (!entry || now - entry.start > 60 * 1000) { entry = { count: 0, start: now }; rateBuckets.set(ip, entry); }
    entry.count += 1;
    if (entry.count > 60) {
        return res.status(429).json({ success: false, error: 'RATE_LIMIT_EXCEEDED', message: 'တောင်းဆိုမှု အကြိမ်ရေများနေပါသည်။ ၁ မိနစ်ခန့်စောင့်ပြီး ထပ်မံကြိုးစားပါ။' });
    }
    next();
});

const TEMP_DIR = path.join(os.tmpdir(), 'mm-ai-studio-tmp');
if (!fs.existsSync(TEMP_DIR)) fs.mkdirSync(TEMP_DIR, { recursive: true });
const upload = multer({ dest: TEMP_DIR, limits: { fileSize: 80 * 1024 * 1024 } });

function checkFFmpegAvailable() {
    return new Promise((resolve) => {
        execFile(CONFIG.ffmpegPath, ['-version'], { timeout: 4000 }, (err) => resolve(!err));
    });
}

async function fetchWithRetry(url, options, maxRetries = 2) {
    let delay = 1000;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
        try {
            const res = await fetch(url, options);
            if (res.ok) return await res.json();
            if ((res.status === 429 || res.status >= 500) && attempt < maxRetries) {
                await new Promise(r => setTimeout(r, delay));
                delay *= 2;
                continue;
            }
            const errBody = await res.json().catch(() => ({}));
            const err = new Error(errBody?.error?.message || `Upstream API Error (${res.status})`);
            err.statusCode = res.status;
            throw err;
        } catch (err) {
            if (attempt === maxRetries) throw err;
            await new Promise(r => setTimeout(r, delay));
            delay *= 2;
        }
    }
}

function pcmBufferToWav(pcmBuffer, sampleRate = 24000) {
    const dataSize = pcmBuffer.length;
    const header = Buffer.alloc(44);
    header.write('RIFF', 0); header.writeUInt32LE(36 + dataSize, 4); header.write('WAVE', 8);
    header.write('fmt ', 12); header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20);
    header.writeUInt16LE(1, 22); header.writeUInt32LE(sampleRate, 24); header.writeUInt32LE(sampleRate * 2, 28);
    header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34); header.write('data', 36); header.writeUInt32LE(dataSize, 40);
    return Buffer.concat([header, pcmBuffer]);
}

function safeUnlink(filePath) {
    if (filePath && fs.existsSync(filePath)) fs.unlink(filePath, () => {});
}

const FRONTEND_HTML_PATH = path.join(__dirname, 'ai_video_studio.html');
app.get(['/', '/index.html'], (req, res) => {
    if (fs.existsSync(FRONTEND_HTML_PATH)) return res.sendFile(FRONTEND_HTML_PATH);
    return res.json({ success: true, service: 'MM AI Video Studio Backend API', health: '/api/v1/health' });
});

app.get(['/api/v1/health', '/healthz'], async (req, res) => {
    const ffmpegReady = await checkFFmpegAvailable();
    const geminiReady = Boolean(CONFIG.geminiApiKey);
    const videoApiReady = Boolean(CONFIG.videoProvider && CONFIG.videoApiKey);
    res.json({
        success: true, status: 'online', environment: CONFIG.nodeEnv, version: '6.0.0',
        capabilities: {
            geminiScript: { ready: geminiReady, model: CONFIG.geminiTextModel, note: geminiReady ? 'Ready' : 'GEMINI_API_KEY not set in server .env' },
            myanmarVoiceTTS: { ready: geminiReady, model: CONFIG.geminiTtsModel, note: geminiReady ? 'Ready (Gemini TTS)' : 'GEMINI_API_KEY required in server .env' },
            textToVideoAI: { ready: videoApiReady, provider: CONFIG.videoProvider || null, supportedProviders: ['veo', 'runway', 'kling'], note: videoApiReady ? `Configured (${CONFIG.videoProvider})` : 'Not connected yet' },
            ffmpegMp4Export: { ready: ffmpegReady, note: ffmpegReady ? 'Ready (H.264 + AAC MP4 Export)' : 'FFmpeg binary not installed on this server' }
        }
    });
});

app.post('/api/v1/script/generate', async (req, res, next) => {
    try {
        if (!CONFIG.geminiApiKey) return res.status(503).json({ success: false, error: 'GEMINI_KEY_MISSING', message: 'Server .env ဖိုင်ထဲတွင် GEMINI_API_KEY ထည့်သွင်းထားခြင်း မရှိသေးပါ။' });
        const { prompt = '', mode = 'creator', productInfo = {} } = req.body || {};
        const trimmedPrompt = String(prompt).trim();
        const isAutoIdea = trimmedPrompt.length === 0 && !productInfo.name;
        const systemInstruction = isAutoIdea
            ? 'You are a creative Myanmar social media video director. Since the user did not provide a prompt, invent ONE trending video idea suitable for Myanmar TikTok/Reels/Facebook audiences, and write a short natural Burmese voiceover script (2 to 3 sentences, max 45 words). Return strictly valid JSON with keys: "idea" and "script". No markdown fences.'
            : 'You are a professional Myanmar video scriptwriter. Write a concise, engaging, natural Burmese voiceover script (2 to 3 short sentences, max 45 words). Return strictly valid JSON with keys: "idea" and "script". No markdown fences.';
        const userQuery = isAutoIdea
            ? `Mode: ${mode}. Please choose a fresh Myanmar video idea and write the Burmese script.`
            : `Mode: ${mode}. ${mode === 'product' ? `Product: "${productInfo.name || ''}" Price: "${productInfo.price || ''}" CTA: "${productInfo.cta || ''}"` : ''}\nUser prompt: ${trimmedPrompt || productInfo.name}`;
        const apiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${CONFIG.geminiTextModel}:generateContent?key=${CONFIG.geminiApiKey}`;
        const data = await fetchWithRetry(apiUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ contents: [{ parts: [{ text: userQuery }] }], systemInstruction: { parts: [{ text: systemInstruction }] }, generationConfig: { responseMimeType: 'application/json' } }) });
        const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
        if (!rawText) throw new Error('Gemini API မှ စာသားပြန်လည်မရရှိပါ။');
        let parsed;
        try { parsed = JSON.parse(rawText); } catch { parsed = { idea: trimmedPrompt || 'AI Video Idea', script: rawText }; }
        res.json({ success: true, autoGeneratedIdea: isAutoIdea, idea: parsed.idea || '', script: parsed.script || rawText });
    } catch (err) { next(err); }
});

app.post('/api/v1/voice/generate', async (req, res, next) => {
    try {
        if (!CONFIG.geminiApiKey) return res.status(503).json({ success: false, error: 'TTS_API_NOT_CONFIGURED', message: 'Myanmar AI Voice ထုတ်ရန် Server .env တွင် GEMINI_API_KEY ထည့်သွင်းရန် လိုအပ်ပါသည်။' });
        const { text = '', voiceId = 'min-khant', tone = 'professional' } = req.body || {};
        const cleanText = String(text).trim();
        if (!cleanText) return res.status(400).json({ success: false, error: 'EMPTY_TEXT', message: 'အသံထုတ်ရန် မြန်မာစာသား ထည့်သွင်းပေးပါ။' });
        const voiceProfile = VOICE_PROFILES[voiceId] || VOICE_PROFILES['min-khant'];
        const toneMap = { professional: 'calm and professional', energetic: 'energetic and persuasive', warm: 'warm and friendly', dramatic: 'deep and dramatic' };
        const ttsPrompt = `${voiceProfile.stylePrompt}, tone is ${toneMap[tone] || 'professional'}: ${cleanText}`;
        const apiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${CONFIG.geminiTtsModel}:generateContent?key=${CONFIG.geminiApiKey}`;
        const result = await fetchWithRetry(apiUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ contents: [{ parts: [{ text: ttsPrompt }] }], generationConfig: { responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voiceProfile.ttsVoiceName } } } } }) });
        const part = result?.candidates?.[0]?.content?.parts?.[0];
        const audioBase64 = part?.inlineData?.data;
        const mimeType = part?.inlineData?.mimeType || 'audio/L16;rate=24000';
        if (!audioBase64) return res.status(502).json({ success: false, error: 'TTS_NO_AUDIO', message: 'TTS API မှ အသံဖိုင် ပြန်လည်မရရှိပါ။' });
        const rateMatch = mimeType.match(/rate=(\d+)/);
        const wavBuffer = pcmBufferToWav(Buffer.from(audioBase64, 'base64'), rateMatch ? parseInt(rateMatch[1], 10) : 24000);
        res.setHeader('Content-Type', 'audio/wav');
        res.setHeader('Content-Disposition', `inline; filename="mm-voice-${voiceId}.wav"`);
        res.send(wavBuffer);
    } catch (err) { next(err); }
});

app.post('/api/v1/video/generate', (req, res) => {
    res.status(501).json({ success: false, status: 'not_configured', supportedProviders: ['veo', 'runway', 'kling'], message: 'AI Text-to-Video API (Veo / Runway / Kling) ကို ချိတ်ဆက်ထားခြင်း မရှိသေးပါ။' });
});

app.get('/api/v1/video/status/:jobId', (req, res) => {
    res.status(501).json({ success: false, status: 'not_configured', jobId: req.params.jobId, message: 'Video Job Status polling requires an active Veo / Runway / Kling provider.' });
});

app.post('/api/v1/video/export-mp4', upload.single('video'), async (req, res, next) => {
    const inputPath = req.file?.path;
    const outputPath = inputPath ? `${inputPath}.mp4` : null;
    try {
        if (!inputPath) return res.status(400).json({ success: false, error: 'NO_VIDEO_FILE', message: 'MP4 ပြောင်းရန် ဗီဒီယိုဖိုင် (video) ထည့်ပေးပါ။' });
        const ffmpegReady = await checkFFmpegAvailable();
        if (!ffmpegReady) { safeUnlink(inputPath); return res.status(503).json({ success: false, error: 'FFMPEG_NOT_INSTALLED', message: 'Server ပေါ်တွင် FFmpeg ထည့်သွင်းထားခြင်း မရှိသေးပါ။' }); }
        const ffmpegArgs = ['-y', '-i', inputPath, '-map', '0:v:0', '-map', '0:a?', '-c:v', 'libx264', '-preset', 'fast', '-crf', '23', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-ar', '48000', '-b:a', '128k', '-movflags', '+faststart', outputPath];
        await new Promise((resolve, reject) => {
            execFile(CONFIG.ffmpegPath, ffmpegArgs, { timeout: 120000 }, (err, stdout, stderr) => err ? reject(new Error(`FFmpeg conversion failed: ${stderr || err.message}`)) : resolve());
        });
        res.setHeader('Content-Type', 'video/mp4');
        res.setHeader('Content-Disposition', `attachment; filename="MM-AI-Studio-${Date.now()}.mp4"`);
        const stream = fs.createReadStream(outputPath);
        stream.on('close', () => { safeUnlink(inputPath); safeUnlink(outputPath); });
        stream.on('error', (err) => { safeUnlink(inputPath); safeUnlink(outputPath); next(err); });
        stream.pipe(res);
    } catch (err) { safeUnlink(inputPath); safeUnlink(outputPath); next(err); }
});

app.use((err, req, res, next) => {
    const status = err.statusCode || (err.name === 'MulterError' ? 400 : 500);
    console.error(`[API Error ${status}]`, err.message);
    res.status(status).json({ success: false, error: err.name || 'SERVER_ERROR', message: err.message || 'Server ဘက်တွင် အမှားတစ်ခု ဖြစ်ပွားခဲ့ပါသည်။' });
});

const server = app.listen(CONFIG.port, CONFIG.host, async () => {
    const ffmpegOk = await checkFFmpegAvailable();
    console.log(`🚀 MM AI Video Studio running on http://${CONFIG.host}:${CONFIG.port} | FFmpeg: ${ffmpegOk ? 'OK' : 'MISSING'}`);
});

function gracefulShutdown(signal) {
    console.log(`[${signal}] Shutting down...`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(1), 10000).unref();
}
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));
