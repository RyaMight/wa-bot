'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const ffmpeg = require('fluent-ffmpeg');
const { create } = require('@open-wa/wa-automate');

const SESSION_DIR = path.resolve(
  process.env.WA_SESSION_DATA_PATH || path.join(__dirname, 'session')
);
const SESSION_ID = process.env.WA_SESSION_ID || 'session';
const BROWSER_PATH =
  process.env.PUPPETEER_EXECUTABLE_PATH || '/usr/bin/chromium';

const MAX_STICKER_SECONDS = Math.min(
  clampNumber(Number(process.env.STICKER_MAX_SECONDS ?? 8), 3, 10, 8),
  8
);
const MAX_STICKER_MS = Math.round(MAX_STICKER_SECONDS * 1000);

const STICKER_FPS = Math.round(
  clampNumber(Number(process.env.STICKER_FPS ?? 12), 1, 20, 12)
);
const STICKER_QUALITY = clampNumber(
  Number(process.env.STICKER_QUALITY ?? 0.6),
  0.05,
  1,
  0.6
);
const MAX_MEDIA_BYTES = Math.round(
  clampNumber(Number(process.env.MAX_MEDIA_MB ?? 64), 5, 128, 64) * 1024 * 1024
);

const STICKER_PACK =
  cleanLabel(process.env.STICKER_PACK, 64) || 'Rayasa';
const STICKER_AUTHOR =
  cleanLabel(process.env.STICKER_AUTHOR, 64) || 'Personal assistant';


const AI_API_KEY = String(process.env.AI_API_KEY || "").trim();
const AI_BASE_URL = String(process.env.AI_BASE_URL || "https://api.kenari.id/v1").trim().replace(/\/+$/, "");
const AI_MODEL = String(process.env.AI_MODEL || "deepseek-v4-1-flash").trim();
const AI_SYSTEM_PROMPT =
  "Kamu adalah Rayasa Personal Assistant di WhatsApp. Jawab dengan ramah, ringkas, jelas, dan langsung ke inti dalam bahasa Indonesia. Gunakan format WhatsApp (*tebal*, _miring_, `kode`) secukupnya.";
const aiHistories = new Map();

const ERROR_MAX_LENGTH = 300;
const MAX_SEEN_MESSAGES = 1000;

const HELP_TEXT = [
  '*Bot Stiker Aktif*',
  '',
  '> Kirim atau balas media dengan perintah berikut:',
  '',
  '*Perintah Utama*',
  '- `.s` — stiker biasa (gambar atau video)',
  '- `.sa` — stiker bersuara (video bersuara atau balas gambar + VN/audio, maks 8 detik)',
  '- `.ai <tanya>` — tanya asisten AI (bisa reply pesan)',
  '',
  '*Opsi Adjust Frame (Opsional)*',
  '- `.s full` / `.sa full` — ukuran penuh tanpa terpotong',
  '- `.s top` / `.sa top` — fokus area atas',
  '- `.s bottom` / `.sa bottom` — fokus area bawah',
  '- `.s left` / `.sa left` — fokus area kiri',
  '- `.s right` / `.sa right` — fokus area kanan',
  '',
  '*Kontrol Bot*',
  '- `.help` — tampilkan panduan ini',
  '- `.stop` — matikan bot sementara di chat ini',
].join('\n');

function timestamp() {
  return new Date().toISOString();
}

const log = {
  info: (...args) => console.log(`[${timestamp()}] [INFO]`, ...args),
  warn: (...args) => console.warn(`[${timestamp()}] [WARN]`, ...args),
  error: (...args) => console.error(`[${timestamp()}] [ERROR]`, ...args),
};

class UserError extends Error {
  constructor(message, cause) {
    super(message);
    this.name = 'UserError';
    if (cause) this.cause = cause;
  }
}

function clampNumber(value, min, max, fallback) {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

function cleanLabel(value, maxLength) {
  return String(value || '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength);
}

function truncate(value, maxLength) {
  const text = String(value || '');
  return text.length > maxLength ? `${text.slice(0, maxLength - 1)}…` : text;
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const index = Math.min(
    Math.floor(Math.log(bytes) / Math.log(1024)),
    units.length - 1
  );
  const value = bytes / 1024 ** index;
  return `${value.toFixed(index === 0 ? 0 : 1)} ${units[index]}`;
}

function normalizeMime(value) {
  return String(value || '')
    .split(';')[0]
    .trim()
    .toLowerCase();
}

const MIME_EXTENSIONS = new Map([
  ['image/jpeg', 'jpg'],
  ['image/jpg', 'jpg'],
  ['image/png', 'png'],
  ['image/webp', 'webp'],
  ['image/gif', 'gif'],
  ['image/bmp', 'bmp'],
  ['image/tiff', 'tiff'],
  ['image/avif', 'avif'],
  ['image/heic', 'heic'],
  ['image/heif', 'heif'],
  ['video/mp4', 'mp4'],
  ['video/webm', 'webm'],
  ['video/quicktime', 'mov'],
  ['video/3gpp', '3gp'],
  ['video/x-matroska', 'mkv'],
  ['video/mpeg', 'mpg'],
  ['audio/ogg', 'ogg'],
  ['audio/opus', 'opus'],
  ['audio/mpeg', 'mp3'],
  ['audio/mp4', 'm4a'],
  ['audio/x-m4a', 'm4a'],
  ['audio/aac', 'aac'],
  ['audio/wav', 'wav'],
  ['audio/x-wav', 'wav'],
  ['audio/webm', 'webm'],
  ['audio/amr', 'amr'],
  ['audio/3gpp', '3gp'],
]);

function extensionForMime(mime) {
  return MIME_EXTENSIONS.get(normalizeMime(mime)) || 'bin';
}

function serializedId(id) {
  if (!id) return '';
  if (typeof id === 'string') return id;
  if (typeof id === 'object') {
    return id._serialized || id.id || id.$1 || '';
  }
  return String(id);
}

function chatIdOf(message) {
  return serializedId(message?.chatId || message?.from);
}

function classifyMessage(message) {
  if (!message || typeof message !== 'object') return null;

  const type = String(message.type || '').toLowerCase();
  const mime = normalizeMime(message.mimetype || message.mimeType);

  if (type === 'image' || mime.startsWith('image/')) return 'image';
  if (type === 'video' || mime.startsWith('video/')) return 'video';
  if (type === 'audio' || type === 'ptt' || mime.startsWith('audio/')) {
    return 'audio';
  }
  return null;
}

function isVisualKind(kind) {
  return kind === 'image' || kind === 'video';
}

function mergeQuotedObjects(raw, parsed) {
  const output = {};
  for (const source of [raw, parsed]) {
    if (!source || typeof source !== 'object') continue;
    for (const [key, value] of Object.entries(source)) {
      if (value !== undefined && value !== null) output[key] = value;
    }
  }
  return output;
}

function getQuotedMessage(message) {
  const raw = message?.quotedMsgObj;
  const parsed = message?.quotedMsg;
  const merged = mergeQuotedObjects(raw, parsed);
  return Object.keys(merged).length > 0 ? merged : null;
}

const COMMAND_RE = /^\.(sa|s)(?:\s+(full|fit|top|bottom|left|right|center))?(?:\s|$)/i;
const VALID_FRAMES = new Set(['full', 'fit', 'top', 'bottom', 'left', 'right', 'center']);

function extractCommand(text) {
  const match = COMMAND_RE.exec(String(text || '').trim());
  if (!match) return null;
  const rawFrame = (match[2] || 'center').toLowerCase();
  const frame = rawFrame === 'fit' ? 'full' : rawFrame;
  return {
    command: match[1].toLowerCase(),
    frame: VALID_FRAMES.has(frame) ? frame : 'center',
  };
}

function resolveCommand(message, quoted) {
  const ownText = String(message?.caption || message?.body || '').trim();
  const ownCommand = extractCommand(ownText);
  if (ownCommand) return ownCommand;

  if (ownText === '' && quoted) {
    const quotedText = String(quoted.caption || quoted.body || '').trim();
    return extractCommand(quotedText);
  }

  return null;
}

function selectSources(message, quoted, command) {
  const currentKind = classifyMessage(message);
  const quotedKind = classifyMessage(quoted);

  let visual = null;
  let visualKind = null;

  if (isVisualKind(currentKind)) {
    visual = message;
    visualKind = currentKind;
  } else if (isVisualKind(quotedKind)) {
    visual = quoted;
    visualKind = quotedKind;
  }

  if (!visual) {
    if (command === 's') {
      throw new UserError('Kirim atau balas gambar/video pakai caption `.s`.');
    }
    throw new UserError(
      'Kirim video bersuara pakai `.sa`, atau balas gambar dengan VN/audio pakai `.sa`.'
    );
  }

  if (command === 's') {
    return {
      visual,
      visualKind,
      audioMessage: null,
      useVideoAudio: false,
    };
  }

  let audioMessage = null;
  if (currentKind === 'audio') {
    audioMessage = message;
  } else if (quotedKind === 'audio') {
    audioMessage = quoted;
  }

  if (!audioMessage && visualKind !== 'video') {
    throw new UserError(
      'Butuh audio atau VN. Balas gambar dengan VN pakai `.sa`, atau kirim video yang ada suaranya.'
    );
  }

  return {
    visual,
    visualKind,
    audioMessage,
    useVideoAudio: !audioMessage && visualKind === 'video',
  };
}

const ACTIVATED_FILE = path.join(SESSION_DIR, 'activated_chats.json');
const activatedChats = new Set();

function loadActivatedChats() {
  try {
    if (!fs.existsSync(ACTIVATED_FILE)) return;
    const raw = JSON.parse(fs.readFileSync(ACTIVATED_FILE, 'utf8'));
    if (Array.isArray(raw)) {
      for (const id of raw) activatedChats.add(String(id));
    }
  } catch (error) {
    log.warn(`Gagal memuat daftar aktivasi: ${error?.message || error}`);
  }
}

function saveActivatedChats() {
  try {
    fs.writeFileSync(
      ACTIVATED_FILE,
      JSON.stringify([...activatedChats], null, 2),
      { mode: 0o600 }
    );
  } catch (error) {
    log.warn(`Gagal menyimpan daftar aktivasi: ${error?.message || error}`);
  }
}

function chatKeysOf(message, chatId) {
  const keys = new Set();
  if (chatId) keys.add(chatId);
  const author = serializedId(message?.author || message?.sender?.id);
  if (author) keys.add(author);
  const phone = String(message?.sender?.id || '').split('@')[0];
  if (phone && /^\d+$/.test(phone)) keys.add(`${phone}@c.us`);
  return [...keys];
}

function isChatActivated(message, chatId) {
  return chatKeysOf(message, chatId).some((k) => activatedChats.has(k));
}

function setChatActivated(message, chatId, active) {
  for (const k of chatKeysOf(message, chatId)) {
    if (active) activatedChats.add(k);
    else activatedChats.delete(k);
  }
  saveActivatedChats();
}

ffmpeg.setFfmpegPath(process.env.FFMPEG_PATH || 'ffmpeg');
if (process.env.FFPROBE_PATH) {
  ffmpeg.setFfprobePath(process.env.FFPROBE_PATH);
}

function probeMedia(filePath) {
  return new Promise((resolve, reject) => {
    ffmpeg.ffprobe(filePath, (error, metadata) => {
      if (error) {
        reject(new UserError('Media nggak kebaca, coba kirim ulang format standar.', error));
        return;
      }
      resolve(metadata);
    });
  });
}

function runFfmpeg(command) {
  return new Promise((resolve, reject) => {
    const stderrTail = [];

    command
      .on('stderr', (line) => {
        stderrTail.push(line);
        if (stderrTail.length > 30) stderrTail.shift();
      })
      .on('error', (error) => {
        const detail = stderrTail.slice(-6).join(' | ');
        if (detail) log.error('Detail ffmpeg:', detail);
        reject(new UserError('Gagal proses media di ffmpeg.', error));
      })
      .on('end', () => resolve())
      .run();
  });
}

async function createStickerAudio(inputPath, outputPath, sourceKind) {
  const metadata = await probeMedia(inputPath);
  const streams = Array.isArray(metadata?.streams) ? metadata.streams : [];
  const hasAudio = streams.some((stream) => stream.codec_type === 'audio');

  if (!hasAudio) {
    if (sourceKind === 'video') {
      throw new UserError('Videonya nggak ada suaranya. Pakai `.s` aja buat stiker biasa.');
    }
    throw new UserError('File audionya kosong / nggak ada suara.');
  }

  await runFfmpeg(
    ffmpeg(inputPath)
      .noVideo()
      .duration(MAX_STICKER_SECONDS)
      .audioCodec('libopus')
      .audioChannels(1)
      .audioFrequency(48000)
      .audioBitrate('48k')
      .outputOptions('-application', 'audio')
      .outputOptions('-vbr', 'on')
      .outputOptions('-map_metadata', '-1')
      .format('ogg')
      .output(outputPath)
  );

  const stat = await fsp.stat(outputPath).catch(() => null);
  if (!stat || stat.size === 0) {
    throw new UserError('Audio gagal diproses.');
  }
  if (stat.size > 1024 * 1024) {
    throw new UserError('File audio terlalu besar, coba yang lebih pendek.');
  }

  return outputPath;
}

async function prepareVisualFrame(inputPath, visualKind, frame, workDir, opts = {}) {
  const size = opts.size || 512;
  let vf = '';
  if (frame === 'full') {
    vf = `scale=${size}:${size}:force_original_aspect_ratio=decrease,pad=${size}:${size}:(ow-iw)/2:(oh-ih)/2:color=0x00000000`;
  } else {
    const posMap = {
      center: 'x=(iw-ow)/2:y=(ih-oh)/2',
      top: 'x=(iw-ow)/2:y=0',
      bottom: 'x=(iw-ow)/2:y=ih-oh',
      left: 'x=0:y=(ih-oh)/2',
      right: 'x=iw-ow:y=(ih-oh)/2',
    };
    const pos = posMap[frame] || posMap.center;
    vf = `crop=min(iw\\,ih):min(iw\\,ih):${pos},scale=${size}:${size}`;
  }

  if (visualKind === 'image') {
    const outPath = path.join(workDir, `framed-${crypto.randomUUID()}.png`);
    await runFfmpeg(
      ffmpeg(inputPath)
        .outputOptions('-vf', vf)
        .frames(1)
        .output(outPath)
    );
    return outPath;
  }

  const safeFps = opts.fps || Math.min(STICKER_FPS, 11);
  const crf = opts.crf || 28;
  const outPath = path.join(workDir, `framed-${crypto.randomUUID()}.mp4`);
  await runFfmpeg(
    ffmpeg(inputPath)
      .duration(MAX_STICKER_SECONDS)
      .outputOptions('-vf', `${vf},fps=${safeFps}`)
      .videoCodec('libx264')
      .outputOptions('-pix_fmt', 'yuv420p')
      .outputOptions('-preset', 'veryfast')
      .outputOptions('-crf', String(crf))
      .noAudio()
      .output(outPath)
  );
  return outPath;
}

function bufferFromDataUrl(dataUrl, fallbackMime) {
  if (Buffer.isBuffer(dataUrl)) {
    return { buffer: dataUrl, mime: normalizeMime(fallbackMime) };
  }
  if (dataUrl instanceof Uint8Array) {
    return { buffer: Buffer.from(dataUrl), mime: normalizeMime(fallbackMime) };
  }
  if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:')) {
    return null;
  }

  const commaIndex = dataUrl.indexOf(',');
  if (commaIndex < 0) return null;

  const meta = dataUrl.slice(5, commaIndex).split(';')[0];
  const mime = normalizeMime(meta || fallbackMime);
  const base64 = dataUrl.slice(commaIndex + 1);
  return { buffer: Buffer.from(base64, 'base64'), mime };
}

async function downloadMediaToFile(client, message, workDir, prefix) {
  let dataUrl;
  let firstError;

  try {
    dataUrl = await client.decryptMedia(message);
  } catch (error) {
    firstError = error;
    const id = serializedId(message?.id);
    if (id) {
      try {
        const loaded = await client.getMessageById(id);
        if (loaded) {
          dataUrl = await client.decryptMedia(loaded);
        }
      } catch (retryError) {
        firstError = retryError;
      }
    }
  }

  const parsed = bufferFromDataUrl(
    dataUrl,
    message?.mimetype || message?.mimeType
  );

  if (!parsed || !parsed.buffer.length) {
    throw new UserError(
      'Media gagal diunduh, coba kirim ulang medianya.',
      firstError
    );
  }

  if (parsed.buffer.length > MAX_MEDIA_BYTES) {
    throw new UserError(
      `File terlalu besar (${formatBytes(parsed.buffer.length)}), maksimal ${formatBytes(MAX_MEDIA_BYTES)}.`
    );
  }

  const extension = extensionForMime(parsed.mime);
  const filePath = path.join(
    workDir,
    `${prefix}-${crypto.randomUUID()}.${extension}`
  );

  await fsp.writeFile(filePath, parsed.buffer, { mode: 0o600 });

  return {
    path: filePath,
    mime: parsed.mime,
    size: parsed.buffer.length,
  };
}

function buildStickerJob(visualKind, audioPath) {
  const job = {
    fit: 'cover',
    quality: STICKER_QUALITY,
    fps: STICKER_FPS,
    pack: STICKER_PACK,
    author: STICKER_AUTHOR,
  };

  if (visualKind === 'video') {
    job.trim = [0, MAX_STICKER_MS];
  }

  if (audioPath) {
    job.audio = audioPath;
  }

  return job;
}

async function cleanupWorkDir(dir) {
  if (!dir) return;
  try {
    await fsp.rm(dir, { recursive: true, force: true, maxRetries: 3 });
  } catch (error) {
    log.warn(`Gagal menghapus folder temporary ${dir}: ${error?.message || error}`);
  }
}

async function setReaction(client, messageId, emoji) {
  const id = serializedId(messageId);
  if (!id) return;
  try {
    if (typeof client.react === 'function') {
      await client.react(id, emoji);
    } else if (typeof client.sendReactionToMessage === 'function') {
      await client.sendReactionToMessage(id, emoji);
    }
  } catch {
    // Abaikan jika chat menolak reaksi tertentu
  }
}

function friendlyError(error) {
  const raw = String(error?.message || error || 'error tidak diketahui')
    .replace(/\s+/g, ' ')
    .trim();

  if (error instanceof UserError) {
    return truncate(raw, ERROR_MAX_LENGTH);
  }

  if (/exceeds 120 frames/i.test(raw)) {
    return 'Durasi/frame video kepanjangan, coba potong videonya di bawah 8 detik.';
  }

  if (/too (?:large|big)|exceeds?.*(?:size|limit)|500 ?kb/i.test(raw)) {
    return 'Ukuran stiker kegedean, coba video yang lebih pendek/simpel.';
  }

  return truncate(`Gagal: ${raw}`, ERROR_MAX_LENGTH);
}

const seenMessageIds = new Set();
const recentMediaTriggers = new Map();
const activeChatLocks = new Set();
let jobQueue = Promise.resolve();

function extractShortMsgKey(messageId) {
  const parts = String(messageId || '').split('_');
  return parts.length >= 3 ? parts[parts.length - 1] : String(messageId || '');
}

function isDuplicateMessage(message, chatId, fingerprint) {
  const messageId = serializedId(message?.id);
  const shortId = extractShortMsgKey(messageId);

  for (const id of [messageId, shortId]) {
    if (!id) continue;
    if (seenMessageIds.has(id)) return true;
    seenMessageIds.add(id);
  }
  while (seenMessageIds.size > MAX_SEEN_MESSAGES) {
    const oldest = seenMessageIds.values().next().value;
    if (oldest) seenMessageIds.delete(oldest);
    else break;
  }

  const mediaSig =
    message?.filehash ||
    message?.deprecatedMms3Url ||
    `${message?.t || ''}|${message?.size || ''}|${fingerprint}`;

  const now = Date.now();
  const last = recentMediaTriggers.get(mediaSig);
  if (last && now - last < 20000) return true;
  recentMediaTriggers.set(mediaSig, now);

  while (recentMediaTriggers.size > MAX_SEEN_MESSAGES) {
    const oldestKey = recentMediaTriggers.keys().next().value;
    if (oldestKey) recentMediaTriggers.delete(oldestKey);
    else break;
  }
  return false;
}

function enqueueJob(task) {
  const run = jobQueue.then(task, task);
  jobQueue = run.catch(() => {});
  return run;
}

async function processStickerCommand(client, message, quoted, parsedCmd) {
  const { command, frame } = parsedCmd;
  const chatId = chatIdOf(message);
  const messageId = serializedId(message.id);
  const startedAt = Date.now();
  let workDir = null;

  try {
    const sources = selectSources(message, quoted, command);

    await setReaction(client, messageId, '⏳');

    workDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'wa-sticker-'));

    const visual = await downloadMediaToFile(
      client,
      sources.visual,
      workDir,
      'visual'
    );

    let audioPath = null;

    if (command === 'sa') {
      if (sources.audioMessage) {
        const audio = await downloadMediaToFile(
          client,
          sources.audioMessage,
          workDir,
          'audio'
        );
        audioPath = await createStickerAudio(
          audio.path,
          path.join(workDir, 'sound.ogg'),
          'audio'
        );
      } else if (sources.useVideoAudio) {
        audioPath = await createStickerAudio(
          visual.path,
          path.join(workDir, 'sound.ogg'),
          'video'
        );
      } else {
        throw new UserError('Butuh audio atau VN.');
      }
    }

    const attempts =
      sources.visualKind === 'video'
        ? [
            { size: 416, fps: 11, quality: 0.48, crf: 28 },
            { size: 352, fps: 9, quality: 0.40, crf: 30 },
            { size: 288, fps: 8, quality: 0.32, crf: 32 },
          ]
        : [{ size: 512, quality: STICKER_QUALITY }];

    let sent = false;
    let lastSendErr = null;

    for (let i = 0; i < attempts.length; i++) {
      const opt = attempts[i];
      try {
        const finalVisualPath = await prepareVisualFrame(
          visual.path,
          sources.visualKind,
          frame,
          workDir,
          opt
        );

        const job = buildStickerJob(sources.visualKind, audioPath);
        job.quality = opt.quality;
        if (opt.fps) job.fps = opt.fps;

        log.info(
          `Mengirim stiker ${command === 'sa' ? 'bersuara' : 'tanpa suara'} ke ${chatId} ` +
            `(visual=${sources.visualKind}, frame=${frame}, attempt=${i + 1}, audio=${audioPath ? 'ya' : 'tidak'})`
        );

        await client.sendSticker(chatId, finalVisualPath, job);
        sent = true;
        break;
      } catch (err) {
        lastSendErr = err;
        const msg = String(err?.message || err);
        if (
          sources.visualKind === 'video' &&
          /too detailed|too (?:large|big)|500 ?kb|exceeds/i.test(msg) &&
          i < attempts.length - 1
        ) {
          log.warn(`Video terlalu detail pada attempt ${i + 1}, kompresi ulang...`);
          continue;
        }
        throw err;
      }
    }

    if (!sent && lastSendErr) throw lastSendErr;

    await setReaction(client, messageId, '✅');
    log.info(`Stiker terkirim ke ${chatId} dalam ${Date.now() - startedAt} ms`);
  } catch (error) {
    log.error(
      `Gagal memproses .${command} untuk ${chatId}:`,
      error?.stack || error
    );
    await setReaction(client, messageId, '❗');
    await client.sendText(chatId, friendlyError(error)).catch(() => {});
  } finally {
    activeChatLocks.delete(chatId);
    await cleanupWorkDir(workDir);
  }
}


async function askAI(chatId, promptText) {
  if (!AI_API_KEY || AI_API_KEY === "PASTE_API_KEY_KENARI_DISINI") {
    throw new UserError("API key AI belum diisi di file `.env`.");
  }

  const history = aiHistories.get(chatId) || [];
  const messages = [
    { role: "system", content: AI_SYSTEM_PROMPT },
    ...history,
    { role: "user", content: promptText },
  ];

  const res = await fetch(`${AI_BASE_URL}/chat/completions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${AI_API_KEY}`,
    },
    body: JSON.stringify({
      model: AI_MODEL,
      messages,
      temperature: 0.7,
      max_tokens: 1024,
    }),
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const errMsg = data?.error?.message || data?.message || `HTTP ${res.status}`;
    throw new UserError(`AI error: ${errMsg}`);
  }

  const reply = String(data?.choices?.[0]?.message?.content || "").trim();
  if (!reply) {
    throw new UserError("AI tidak memberikan jawaban.");
  }

  const nextHistory = [
    ...history,
    { role: "user", content: promptText },
    { role: "assistant", content: reply },
  ].slice(-8);
  aiHistories.set(chatId, nextHistory);

  return reply;
}

async function processAiCommand(client, message, quoted, promptRaw) {
  const chatId = chatIdOf(message);
  const messageId = serializedId(message.id);

  try {
    await setReaction(client, messageId, "⏳");

    const quotedText = String(quoted?.caption || quoted?.body || "").trim();
    let finalPrompt = promptRaw;
    if (quotedText && promptRaw) {
      finalPrompt = `Konteks pesan yang dibalas: "${quotedText}"\n\nPertanyaan: ${promptRaw}`;
    } else if (quotedText && !promptRaw) {
      finalPrompt = `Jelaskan atau tanggapi pesan ini: "${quotedText}"`;
    }

    if (!finalPrompt) {
      throw new UserError("Tulis pertanyaan setelah `.ai`, misalnya: `.ai halo siapa kamu?`");
    }

    const answer = await askAI(chatId, finalPrompt);
    await client.sendText(chatId, answer);
    await setReaction(client, messageId, "✅");
  } catch (error) {
    log.error(`Gagal memproses .ai untuk ${chatId}:`, error?.stack || error);
    await setReaction(client, messageId, "❗");
    await client.sendText(chatId, friendlyError(error)).catch(() => {});
  } finally {
    activeChatLocks.delete(chatId);
  }
}

function handleIncomingMessage(client, message) {
  try {
    if (!message || message.fromMe || message.isNotification) return;

    const chatId = chatIdOf(message);
    if (!chatId || chatId === 'status@broadcast') return;

    const rawBody = String(message?.caption || message?.body || '').trim();
    const controlMatch = /^\.(start|help|menu|stop)(?:\s|$)/i.exec(rawBody);

    if (controlMatch) {
      const ctrl = controlMatch[1].toLowerCase();
      const ctrlKey = `ctrl:${ctrl}:${serializedId(message.id) || message.t || ''}`;
      if (isDuplicateMessage(message, chatId, ctrlKey)) return;

      if (ctrl === 'start') {
        setChatActivated(message, chatId, true);
        log.info(`Bot diaktifkan untuk ${chatId} via .start`);
        void client.sendText(chatId, HELP_TEXT);
        return;
      }

      if (ctrl === 'help' || ctrl === 'menu') {
        void client.sendText(chatId, HELP_TEXT);
        return;
      }

      if (ctrl === 'stop') {
        setChatActivated(message, chatId, false);
        log.info(`Bot dinonaktifkan untuk ${chatId} via .stop`);
        void client.sendText(chatId, 'Bot dimatikan. Ketik `.start` kalau mau pakai lagi.');
        return;
      }
    }


    const aiMatch = /^\.ai(?:\s+([\s\S]*))?$/i.exec(rawBody);
    if (aiMatch) {
      if (!isChatActivated(message, chatId)) {
        const promptKey = `unactivated-ai:${serializedId(message.id) || message.t || ""}`;
        if (!isDuplicateMessage(message, chatId, promptKey)) {
          void setReaction(client, message.id, "❗");
          void client.sendText(
            chatId,
            "Bot belum aktif di chat ini. Ketik `.start` dulu untuk mulai."
          );
        }
        return;
      }

      const promptText = String(aiMatch[1] || "").trim();
      const fingerprint = `ai:${promptText.slice(0, 32)}`;
      if (activeChatLocks.has(chatId) || isDuplicateMessage(message, chatId, fingerprint)) {
        return;
      }

      activeChatLocks.add(chatId);
      const quotedForAi = getQuotedMessage(message);
      enqueueJob(() => processAiCommand(client, message, quotedForAi, promptText)).catch(
        (error) => {
          activeChatLocks.delete(chatId);
          log.error("Kesalahan antrean AI:", error?.stack || error);
        }
      );
      return;
    }

    const quoted = getQuotedMessage(message);
    const parsedCmd = resolveCommand(message, quoted);
    if (!parsedCmd) return;

    if (!isChatActivated(message, chatId)) {
      const promptKey = `unactivated:${serializedId(message.id) || message.t || ''}`;
      if (!isDuplicateMessage(message, chatId, promptKey)) {
        void setReaction(client, message.id, '❗');
        void client.sendText(
          chatId,
          'Bot belum aktif di chat ini. Ketik `.start` dulu untuk mulai dan lihat daftar perintah.'
        );
      }
      return;
    }

    const { command, frame } = parsedCmd;
    const messageId = serializedId(message.id);
    const fingerprint = `${command}:${frame}:${message.type || ''}`;

    if (activeChatLocks.has(chatId) || isDuplicateMessage(message, chatId, fingerprint)) {
      log.warn(`Event duplikat/concurrent diabaikan untuk ${chatId}`);
      return;
    }

    activeChatLocks.add(chatId);
    log.info(
      `Perintah .${command} (${frame}) dari ${chatId} (pesan ${messageId || 'tanpa-id'})`
    );

    enqueueJob(() =>
      processStickerCommand(client, message, quoted, parsedCmd)
    ).catch((error) => {
      activeChatLocks.delete(chatId);
      log.error('Kesalahan tak terduga di antrean:', error?.stack || error);
    });
  } catch (error) {
    log.error('Kesalahan saat membaca pesan:', error?.stack || error);
  }
}

function ensureSessionDir() {
  try {
    fs.mkdirSync(SESSION_DIR, { recursive: true, mode: 0o700 });
    fs.accessSync(SESSION_DIR, fs.constants.R_OK | fs.constants.W_OK);
  } catch (error) {
    throw new Error(
      `Folder sesi "${SESSION_DIR}" tidak dapat ditulis. Detail: ${error?.message || error}`
    );
  }
}

function assertBrowserExecutable() {
  try {
    fs.accessSync(BROWSER_PATH, fs.constants.X_OK);
  } catch {
    throw new Error(`Chromium tidak ditemukan di "${BROWSER_PATH}".`);
  }
}

function buildCreateConfig() {
  const config = {
    sessionId: SESSION_ID,
    sessionDataPath: SESSION_DIR,
    headless: true,
    useChrome: false,
    executablePath: BROWSER_PATH,
    qrTimeout: 0,
    authTimeout: 0,
    qrLogSkip: false,
    chromiumArgs: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
    ],
  };

  if (process.env.WA_LICENSE_KEY) {
    config.licenseKey = process.env.WA_LICENSE_KEY;
  }

  if (process.env.WA_SESSION_DATA_ENCRYPTION_KEY) {
    config.sessionDataEncryptionKey =
      process.env.WA_SESSION_DATA_ENCRYPTION_KEY;
  }

  return config;
}

let client = null;
let shuttingDown = false;

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;

  log.info(`Menerima ${signal}, menghentikan bot...`);
  try {
    if (client) await client.stop(signal);
  } catch (error) {
    log.error('Gagal menghentikan client:', error?.message || error);
  } finally {
    process.exit(0);
  }
}

async function main() {
  process.umask(0o077);
  ensureSessionDir();
  loadActivatedChats();
  assertBrowserExecutable();

  log.info('====================================================');
  log.info(' WA Sound Sticker Bot');
  log.info(` Session  : ${SESSION_ID} (${SESSION_DIR})`);
  log.info(` Durasi   : maksimal ${MAX_STICKER_SECONDS} detik (${STICKER_FPS} FPS)`);
  log.info(` Pack     : "${STICKER_PACK}"`);
  log.info('====================================================');

  client = await create(buildCreateConfig());

  log.info('✅ WhatsApp siap. Bot stiker aktif.');

  client.onMessage((message) => handleIncomingMessage(client, message));

  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => {
      void shutdown(signal);
    });
  }
}

process.on('unhandledRejection', (reason) => {
  log.error('Unhandled rejection:', reason?.stack || reason);
});

process.on('uncaughtException', (error) => {
  log.error('Uncaught exception:', error?.stack || error);
  process.exit(1);
});

main().catch((error) => {
  log.error('Gagal menjalankan bot:', error?.stack || error);
  process.exit(1);
});
