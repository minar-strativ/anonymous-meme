// Video handling for comments. Needs ffmpeg and ffprobe on the PATH; the server turns video off if they're missing.
// Hardening, because these tools parse files from strangers:
//  - execFile with an argument list, never a shell.
//  - Only real MP4/MOV and WebM/Matroska files get in: the first bytes are checked, then the demuxer is forced with -f,
//    so ffmpeg never auto-detects something exotic (HLS playlists, concat lists) that can read other files.
//  - `-protocol_whitelist file` as well, so nothing can reach the network.
//  - Probe and encode agree on the stream (-map 0:V:0 skips cover art) and the decoder enforces a pixel cap itself.
const fs = require('node:fs');
const { execFile, execFileSync } = require('node:child_process');
const { promisify } = require('node:util');

const run = promisify(execFile);

const MAX_SECONDS = 30;
const MAX_PIXELS = 4096 * 4096; // per frame; a 4K phone clip is about 8 million
const TRANSCODE_TIMEOUT_MS = 60e3;
const SAFE_INPUT = ['-protocol_whitelist', 'file', '-max_pixels', String(MAX_PIXELS)];

function videoAvailable() {
  try {
    for (const tool of ['ffmpeg', 'ffprobe']) execFileSync(tool, ['-version'], { stdio: 'ignore', timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

// 'mov' (mp4, mov) or 'matroska' (webm), judged by the file's own first bytes, or null.
async function sniffFormat(file) {
  const handle = await fs.promises.open(file, 'r');
  try {
    const head = Buffer.alloc(12);
    await handle.read(head, 0, 12, 0);
    if (head.subarray(4, 8).toString('latin1') === 'ftyp') return 'mov';
    if (head.readUInt32BE(0) === 0x1a45dfa3) return 'matroska';
    return null;
  } finally {
    await handle.close();
  }
}

// Resolves to { ok: true, format } or { ok: false, error } so callers can show the reason.
async function probeVideo(file) {
  const bad = { ok: false, error: 'That file is not a valid video' };
  const format = await sniffFormat(file).catch(() => null);
  if (!format) return bad;
  let info;
  try {
    const { stdout } = await run('ffprobe', [
      '-v', 'error', ...SAFE_INPUT, '-f', format, '-print_format', 'json', '-show_format', '-show_streams', file,
    ], { timeout: 15e3, maxBuffer: 1024 * 1024 });
    info = JSON.parse(stdout);
  } catch {
    return bad;
  }
  // Cover art is a video stream too; the encode below skips it, so the checks here do as well.
  const videos = (info.streams ?? []).filter((s) => s.codec_type === 'video' && s.disposition?.attached_pic !== 1);
  const seconds = Number(info.format?.duration);
  if (!videos.length || !Number.isFinite(seconds) || seconds <= 0) return bad;
  if (seconds > MAX_SECONDS) return { ok: false, error: `Videos can be up to ${MAX_SECONDS} seconds` };
  if (videos.some((v) => !(v.width > 0 && v.height > 0) || v.width * v.height > MAX_PIXELS)) {
    return { ok: false, error: 'That video is too large' };
  }
  return { ok: true, format };
}

// Re-encodes to a small mp4 every browser plays, and drops all metadata (GPS, device, title).
async function transcodeVideo(input, output, format) {
  try {
    await run('ffmpeg', [
      '-nostdin', '-v', 'error', '-y', ...SAFE_INPUT, '-f', format, '-i', input,
      '-map', '0:V:0', '-map', '0:a:0?', '-t', String(MAX_SECONDS),
      '-vf', "scale='min(720,iw)':-2", '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '28', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '96k', '-map_metadata', '-1', '-map_chapters', '-1', '-movflags', '+faststart', output,
    ], { timeout: TRANSCODE_TIMEOUT_MS, killSignal: 'SIGKILL' });
    return true;
  } catch {
    return false;
  }
}

// One transcode at a time, so a burst of videos waits in line instead of using every CPU core.
let tail = Promise.resolve();
const inLine = (job) => {
  const result = tail.then(job);
  tail = result.catch(() => {});
  return result;
};

module.exports = { videoAvailable, probeVideo, transcodeVideo, inLine, MAX_SECONDS };
