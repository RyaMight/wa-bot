'use strict';

/**
 * WA Sound Sticker Bot
 * --------------------
 * Bot WhatsApp untuk membuat:
 *  - Stiker bersuara (.sa) dari video yang memiliki audio
 *  - Stiker bersuara (.sa) dari gambar + voice note/audio (termasuk via reply)
 *  - Stiker tanpa suara (.s) dari gambar/video
 *
 * Catatan:
 *  - open-wa v5 sudah memiliki dukungan native untuk sound sticker melalui
 *    client.sendSticker(..., { audio }). ffmpeg hanya dipakai untuk memotong
 *    durasi dan menyiapkan audio mono Ogg Opus agar kompatibel.
 *  - Login pertama memakai linkCode (pairing code), bukan scan QR. open-wa
 *    tetap menjalankan Chromium di belakang layar; pengguna tidak perlu
 *    membuka atau menginstal Chromium secara manual.
 *  - Semua file sementara disimpan dalam satu folder kerja per pesan dan
 *    dihapus di blok finally, baik saat berhasil maupun gagal.
 */

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const readline = require('node:readline/promises');
const ffmpeg = require('fluent-ffmpeg');
const { create } = require('@open-wa/wa-automate');

// ---------------------------------------------------------------------------
// Konfigurasi
// ---------------------------------------------------------------------------

const SESSION_DIR = path.resolve(
  process.env.WA_SESSION_DATA_PATH || path.join(__dirname, 'session')
);
const SESSION_ID = process.env.WA_SESSION_ID || 'session';
const BROWSER_PATH =
  process.env.PUPPETEER_EXECUTABLE_PATH || '/usr/bin/chromium';

// Batas durasi stiker: default 9 detik, boleh 8-10 detik.
const MAX_STICKER_SECONDS = clampNumber(
  Number(process.env.STICKER_MAX_SECONDS ?? 9),
  8,
  10,
  9
);
const MAX_STICKER_MS = Math.round(MAX_STICKER_SECONDS * 1000);

const STICKER_FPS = Math.round(
  clampNumber(Number(process.env.STICKER_FPS ?? 15), 1, 30, 15)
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
  cleanLabel(process.env.STICKER_PACK, 64) || 'Stiker Suara';
const STICKER_AUTHOR =
  cleanLabel(process.env.STICKER_AUTHOR, 64) || 'WA Sticker Bot';

const PROCESSING_TEXT = '⏳ Memproses...';
const SUCCESS_TEXT = '✅ Stiker berhasil dikirim.';
const ERROR_MAX_LENGTH = 320;
const MAX_SEEN_MESSAGES = 1000;

// ---------------------------------------------------------------------------
// Logging & error
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// Utilitas umum
// ---------------------------------------------------------------------------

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

const COMMAND_RE = /^\.(sa|s)(?:\s|$)/i;

function extractCommand(text) {
  const match = COMMAND_RE.exec(String(text || '').trim());
  return match ? match[1].toLowerCase() : null;
}

/**
 * Perintah diambil dari caption/body pesan saat ini. Jika pesan saat ini tidak
 * memiliki teks (mis. voice note yang membalas gambar), perintah boleh berasal
 * dari pesan yang di-quote.
 */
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

/**
 * Menentukan sumber visual dan audio untuk sebuah perintah.
 *
 * .s  : gambar/video boleh dari pesan saat ini atau pesan yang di-reply.
 * .sa : visual dari pesan saat ini/di-reply, audio dari pesan audio yang
 *       tersedia, atau audio bawaan video jika visualnya video bersuara.
 */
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
      throw new UserError(
        'Perintah .s membutuhkan gambar atau video. Kirim media dengan caption .s, atau balas media tersebut dengan .s.'
      );
    }
    throw new UserError(
      'Perintah .sa membutuhkan video bersuara, atau gambar + audio/voice note. Balas gambar dengan voice note ber-caption .sa, atau kirim video bersuara dengan caption .sa.'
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
      'Stiker bersuara membutuhkan audio/voice note. Balas gambar dengan audio/voice note ber-caption .sa, atau kirim video yang memiliki suara.'
    );
  }

  return {
    visual,
    visualKind,
    audioMessage,
    useVideoAudio: !audioMessage && visualKind === 'video',
  };
}

// ---------------------------------------------------------------------------
// ffmpeg
// ---------------------------------------------------------------------------

ffmpeg.setFfmpegPath(process.env.FFMPEG_PATH || 'ffmpeg');
if (process.env.FFPROBE_PATH) {
  ffmpeg.setFfprobePath(process.env.FFPROBE_PATH);
}

function probeMedia(filePath) {
  return new Promise((resolve, reject) => {
    ffmpeg.ffprobe(filePath, (error, metadata) => {
      if (error) {
        const message = String(error.message || error);
        if (/ENOENT|not found|spawn ffprobe/i.test(message)) {
          reject(
            new UserError(
              'ffprobe tidak ditemukan. Pastikan ffmpeg terpasang di server atau gunakan image Docker proyek ini.',
              error
            )
          );
        } else {
          reject(
            new UserError(
              'Media tidak dapat dibaca. Pastikan format gambar/video/audio didukung.',
              error
            )
          );
        }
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
        const message = String(error?.message || error);
        const missing = /ENOENT|not found|spawn ffmpeg/i.test(message);
        reject(
          new UserError(
            missing
              ? 'ffmpeg tidak ditemukan. Pasang ffmpeg atau gunakan image Docker proyek ini.'
              : 'Gagal memproses media dengan ffmpeg. Format media mungkin tidak didukung.',
            error
          )
        );
      })
      .on('end', () => resolve())
      .run();
  });
}

/**
 * Ekstrak audio dari video/audio, potong ke batas durasi stiker, lalu encode
 * menjadi mono Ogg Opus 48 kHz. Format ini adalah format yang dipakai voice
 * note WhatsApp sehingga tidak perlu konversi tambahan di browser.
 */
async function createStickerAudio(inputPath, outputPath, sourceKind) {
  const metadata = await probeMedia(inputPath);
  const streams = Array.isArray(metadata?.streams) ? metadata.streams : [];
  const hasAudio = streams.some((stream) => stream.codec_type === 'audio');

  if (!hasAudio) {
    if (sourceKind === 'video') {
      throw new UserError(
        'Video tersebut tidak memiliki trek audio. Gunakan .s untuk membuat stiker tanpa suara.'
      );
    }
    throw new UserError('File audio tersebut tidak memiliki trek suara yang bisa dipakai.');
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
    throw new UserError('Audio gagal diproses menjadi stiker bersuara.');
  }
  if (stat.size > 1024 * 1024) {
    throw new UserError(
      'Audio hasil konversi terlalu besar (lebih dari 1 MB). Coba audio yang lebih pendek.'
    );
  }

  return outputPath;
}

// ---------------------------------------------------------------------------
// Media download & pemrosesan
// ---------------------------------------------------------------------------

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

    // Beberapa pesan quoted hanya membawa stub. Coba ambil pesan lengkap
    // berdasarkan ID lalu dekripsi ulang.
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
      'Media tidak dapat diunduh. Kemungkinan media sudah kedaluwarsa atau belum selesai diunduh. Kirim ulang media lalu coba lagi.',
      firstError
    );
  }

  if (parsed.buffer.length > MAX_MEDIA_BYTES) {
    throw new UserError(
      `Media terlalu besar (${formatBytes(parsed.buffer.length)}). Batas saat ini ${formatBytes(MAX_MEDIA_BYTES)}.`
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
    fit: 'contain',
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

// ---------------------------------------------------------------------------
// Status & pesan error
// ---------------------------------------------------------------------------

async function updateStatus(client, chatId, statusId, text) {
  if (statusId) {
    try {
      await client.editMessage(statusId, text);
      return;
    } catch (error) {
      log.warn(`Gagal mengedit pesan status: ${error?.message || error}`);
    }
  }

  try {
    await client.sendText(chatId, text);
  } catch (error) {
    log.warn(`Gagal mengirim pesan status: ${error?.message || error}`);
  }
}

function friendlyError(error) {
  const raw = String(error?.message || error || 'Kesalahan tidak diketahui')
    .replace(/\s+/g, ' ')
    .trim();

  if (error?.outcome === 'unknown') {
    return 'Status pengiriman stiker tidak pasti karena koneksi terputus. Periksa chat terlebih dahulu sebelum mencoba lagi.';
  }

  if (error instanceof UserError) {
    return truncate(raw, ERROR_MAX_LENGTH);
  }

  if (/sound sticker|audio sticker|sticker.*sound|sound.*sticker/i.test(raw)) {
    return 'Stiker bersuara tidak didukung oleh akun/versi WhatsApp ini. Perbarui WhatsApp lalu coba lagi.';
  }

  if (/too (?:large|big)|exceeds?.*(?:size|limit)|500 ?kb/i.test(raw)) {
    return 'Stiker terlalu besar. Gunakan video yang lebih pendek/sederhana, atau turunkan STICKER_FPS/STICKER_QUALITY.';
  }

  if (/ENOENT.*ffmpeg|ffmpeg.*not found|spawn ffmpeg/i.test(raw)) {
    return 'ffmpeg tidak ditemukan di server. Pasang ffmpeg atau gunakan image Docker proyek ini.';
  }

  if (/ENOENT.*ffprobe|ffprobe.*not found|spawn ffprobe/i.test(raw)) {
    return 'ffprobe tidak ditemukan di server. Pasang ffmpeg atau gunakan image Docker proyek ini.';
  }

  if (/license/i.test(raw)) {
    return 'Fitur ini memerlukan lisensi open-wa yang valid. Periksa konfigurasi lisensi Anda.';
  }

  return truncate(`Kesalahan: ${raw}`, ERROR_MAX_LENGTH);
}

// ---------------------------------------------------------------------------
// Queue & idempotensi
// ---------------------------------------------------------------------------

const seenMessageIds = new Set();
let jobQueue = Promise.resolve();

function isDuplicateMessage(messageId) {
  if (!messageId) return false;
  if (seenMessageIds.has(messageId)) return true;

  seenMessageIds.add(messageId);
  if (seenMessageIds.size > MAX_SEEN_MESSAGES) {
    const oldest = seenMessageIds.values().next().value;
    if (oldest) seenMessageIds.delete(oldest);
  }
  return false;
}

/**
 * Memproses job secara berurutan agar Chromium dan ffmpeg tidak dibanjiri
 * banyak proses berat sekaligus.
 */
function enqueueJob(task) {
  const run = jobQueue.then(task, task);
  jobQueue = run.catch(() => {});
  return run;
}

// ---------------------------------------------------------------------------
// Handler perintah
// ---------------------------------------------------------------------------

async function processStickerCommand(client, message, quoted, command) {
  const chatId = chatIdOf(message);
  const startedAt = Date.now();
  let statusId = null;
  let workDir = null;

  try {
    statusId = await client.sendText(chatId, PROCESSING_TEXT);
    workDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'wa-sticker-'));

    const sources = selectSources(message, quoted, command);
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
        throw new UserError('Stiker bersuara membutuhkan audio/voice note.');
      }
    }

    const job = buildStickerJob(sources.visualKind, audioPath);

    log.info(
      `Mengirim stiker ${command === 'sa' ? 'bersuara' : 'tanpa suara'} ke ${chatId} ` +
        `(visual=${sources.visualKind}, audio=${audioPath ? 'ya' : 'tidak'}, ` +
        `durasi maks=${MAX_STICKER_SECONDS}s)`
    );

    await client.sendSticker(chatId, visual.path, job);
    await updateStatus(client, chatId, statusId, SUCCESS_TEXT);

    log.info(
      `Stiker terkirim ke ${chatId} dalam ${Date.now() - startedAt} ms`
    );
  } catch (error) {
    log.error(
      `Gagal memproses .${command} untuk ${chatId}:`,
      error?.stack || error
    );
    await updateStatus(
      client,
      chatId,
      statusId,
      `❌ Gagal: ${friendlyError(error)}`
    );
  } finally {
    await cleanupWorkDir(workDir);
  }
}

function handleIncomingMessage(client, message) {
  try {
    if (!message || message.fromMe || message.isNotification) return;

    const chatId = chatIdOf(message);
    if (!chatId || chatId === 'status@broadcast') return;

    const quoted = getQuotedMessage(message);
    const command = resolveCommand(message, quoted);
    if (!command) return;

    const messageId = serializedId(message.id);
    if (isDuplicateMessage(messageId)) {
      log.warn(`Pesan duplikat diabaikan: ${messageId}`);
      return;
    }

    log.info(
      `Perintah .${command} dari ${chatId} (pesan ${messageId || 'tanpa-id'})`
    );

    enqueueJob(() =>
      processStickerCommand(client, message, quoted, command)
    ).catch((error) => {
      log.error(
        'Kesalahan tak terduga di antrean:',
        error?.stack || error
      );
    });
  } catch (error) {
    log.error('Kesalahan saat membaca pesan:', error?.stack || error);
  }
}

// ---------------------------------------------------------------------------
// Startup & shutdown
// ---------------------------------------------------------------------------

function ensureSessionDir() {
  try {
    fs.mkdirSync(SESSION_DIR, { recursive: true, mode: 0o700 });
    fs.accessSync(SESSION_DIR, fs.constants.R_OK | fs.constants.W_OK);
  } catch (error) {
    throw new Error(
      `Folder sesi "${SESSION_DIR}" tidak dapat ditulis. ` +
        'Di Docker/Linux jalankan: mkdir -p ./session && sudo chown -R 1000:1000 ./session. ' +
        `Detail: ${error?.message || error}`
    );
  }
}

function sessionFilePath() {
  return path.join(SESSION_DIR, `${SESSION_ID}.data.json`);
}

function normalizePhoneNumber(raw) {
  let digits = String(raw || '').replace(/\D/g, '');

  // Kemudahan untuk nomor Indonesia: 08xxx -> 628xxx.
  if (digits.startsWith('0')) {
    digits = `62${digits.slice(1)}`;
  }

  if (digits.length < 8 || digits.length > 15) {
    throw new Error(
      'Nomor WhatsApp tidak valid. Gunakan format internasional tanpa +, contoh 628123456789.'
    );
  }

  return digits;
}

async function promptPhoneNumber() {
  if (!process.stdin.isTTY) {
    throw new Error(
      'Nomor WhatsApp belum diisi. Set WA_PHONE_NUMBER=628123456789 (format internasional tanpa +), lalu jalankan ulang. ' +
        'Di Docker, isi WA_PHONE_NUMBER melalui file .env atau docker-compose.yml.'
    );
  }

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  try {
    const answer = await rl.question(
      'Masukkan nomor WhatsApp (contoh 628123456789 / 08123456789): '
    );
    return normalizePhoneNumber(answer);
  } finally {
    rl.close();
  }
}

/**
 * open-wa v5 mendukung login lewat kode tautan (link code), bukan QR.
 * Nomor hanya diminta saat session belum ada. Setelah session tersimpan,
 * restart berikutnya langsung memakai session tersebut.
 */
async function resolveLinkCode() {
  if (fs.existsSync(sessionFilePath())) {
    log.info(
      `Session ditemukan di ${sessionFilePath()}. Tidak perlu kode tautan baru.`
    );
    return null;
  }

  if (process.env.WA_PHONE_NUMBER) {
    const phone = normalizePhoneNumber(process.env.WA_PHONE_NUMBER);
    log.info(`Login pertama: memakai kode tautan untuk nomor ${phone}.`);
    return phone;
  }

  log.info(
    'Session belum ada. Masukkan nomor WhatsApp untuk mendapatkan kode tautan.'
  );
  const phone = await promptPhoneNumber();
  log.info(`Login pertama: memakai kode tautan untuk nomor ${phone}.`);
  return phone;
}

function assertBrowserExecutable() {
  try {
    fs.accessSync(BROWSER_PATH, fs.constants.X_OK);
  } catch {
    throw new Error(
      `Chromium tidak ditemukan atau tidak dapat dieksekusi di "${BROWSER_PATH}". ` +
        'Set PUPPETEER_EXECUTABLE_PATH ke path Chromium/Chrome yang valid. ' +
        'Di Docker, path default adalah /usr/bin/chromium.'
    );
  }
}

function buildCreateConfig(linkCode) {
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

  if (linkCode) {
    config.linkCode = linkCode;
  }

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

  log.info(`Menerima ${signal}, menghentikan bot dengan aman...`);
  try {
    if (client) await client.stop(signal);
  } catch (error) {
    log.error('Gagal menghentikan client:', error?.message || error);
  } finally {
    process.exit(0);
  }
}

async function main() {
  // Session file adalah kredensial. Batasi permission file yang dibuat proses.
  process.umask(0o077);

  ensureSessionDir();
  assertBrowserExecutable();

  log.info('====================================================');
  log.info(' WA Sound Sticker Bot');
  log.info(` Session  : ${SESSION_ID} (${SESSION_DIR})`);
  log.info(` Chromium : ${BROWSER_PATH}`);
  log.info(` ffmpeg   : ${process.env.FFMPEG_PATH || 'ffmpeg (PATH)'}`);
  log.info(` Durasi   : maksimal ${MAX_STICKER_SECONDS} detik`);
  log.info(` Pack     : "${STICKER_PACK}"`);
  log.info(` Author   : "${STICKER_AUTHOR}"`);
  log.info('====================================================');

  const linkCode = await resolveLinkCode();

  if (linkCode) {
    log.info('Mode login: KODE TAUTAN (tanpa scan QR).');
    log.info('Kode akan dicetak open-wa beberapa saat setelah baris ini.');
    log.info(
      'Buka WhatsApp > Perangkat tertaut > Tautkan perangkat > Tautkan dengan nomor telepon.'
    );
    log.info('Masukkan kode 8 karakter dari log ke ponsel kamu.');
    log.info('Docker: lihat kode dengan "docker logs -f wa-sticker-bot".');
  } else {
    log.info('Session ditemukan. Menghubungkan tanpa kode tautan baru...');
  }

  client = await create(buildCreateConfig(linkCode));

  log.info('✅ WhatsApp siap. Bot stiker aktif.');
  log.info(
    'Kirim video bersuara + caption .sa, atau balas gambar dengan voice note + caption .sa.'
  );
  log.info('Gunakan .s untuk stiker tanpa suara.');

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
