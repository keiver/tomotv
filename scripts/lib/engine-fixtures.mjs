// The clips, films, guide and playlist the engine's Swift tests read, generated once into packages/tomo-engine/.build/engine-fixtures.

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { ssaScript } from "./ssa-script.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const STORED = join(ROOT, "packages/tomo-engine/Tests/Fixtures");
const CACHE = join(ROOT, "packages/tomo-engine/.build/engine-fixtures");

export const FFMPEG = "/opt/homebrew/bin/ffmpeg";
export const FFPROBE = "/opt/homebrew/bin/ffprobe";

function ffmpeg(args) {
  return new Promise((done, fail) => {
    const child = spawn(FFMPEG, ["-v", "error", "-nostdin", "-y", ...args], { stdio: ["ignore", "ignore", "pipe"] });
    let errors = "";
    child.stderr.on("data", (chunk) => (errors = (errors + chunk).slice(-2000)));
    child.on("error", fail);
    child.on("close", (code) => (code === 0 ? done() : fail(new Error(`ffmpeg ${args.at(-1)}: ${errors.trim() || `exit ${code}`}`))));
  });
}

const picture = (size, rate, seconds) => ["-f", "lavfi", "-i", `testsrc2=size=${size}:rate=${rate}:duration=${seconds}`];
const tone = (seconds, frequency = 440, rate = 48000) => ["-f", "lavfi", "-i", `sine=frequency=${frequency}:sample_rate=${rate}:duration=${seconds}`];
const h264 = (gop, bitrate) => ["-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p", "-bf", "0", "-g", String(gop), "-keyint_min", String(gop), "-sc_threshold", "0", "-b:v", bitrate];
const AAC = ["-c:a", "aac", "-b:a", "96k", "-ac", "2"];

async function download(url, sha256, out) {
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(300_000) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const body = Buffer.from(await response.arrayBuffer());
      const got = createHash("sha256").update(body).digest("hex");
      if (got !== sha256) throw new Error(`sha256 ${got}, expected ${sha256}`);
      return writeFileSync(out, body);
    } catch (error) {
      if (attempt === 4) throw new Error(`${url}: ${error.message}`, { cause: error });
      await new Promise((wait) => setTimeout(wait, attempt * 5000));
    }
  }
}

/** The NAL units of an Annex B stream, without their start codes. */
function nalUnits(stream) {
  const units = [];
  const code = Buffer.from([0, 0, 1]);
  for (let at = stream.indexOf(code); at >= 0;) {
    const next = stream.indexOf(code, at + 3);
    let end = next < 0 ? stream.length : next;
    if (next >= 0) while (stream[end - 1] === 0) end--;
    units.push(stream.subarray(at + 3, end));
    at = next;
  }
  return units;
}

const START_CODE = Buffer.from([0, 0, 0, 1]);

/** CEA-608 pop-on captions, "TOMO CAPTION n" every two seconds, in an SEI ahead of each picture. */
async function captions({ out, scratch }) {
  const [rate, seconds] = [30, 20];
  const bare = join(scratch, "bare.h264");
  await ffmpeg([...picture("400x300", rate, seconds), ...h264(rate, "180k"), "-x264-params", "aud=1:slices=1", "-f", "h264", bare]);
  const pairs = Array.from({ length: rate * seconds }, () => [0, 0]);
  const control = (code) => [
    [0x14, code],
    [0x14, code],
  ];
  for (let second = 0; second < seconds; second += 2) {
    const text = Buffer.from(`TOMO CAPTION ${second / 2 + 1}`.padEnd(16, "\0"));
    const letters = Array.from({ length: text.length / 2 }, (_, i) => [text[2 * i], text[2 * i + 1]]);
    pairs.splice(second * rate, letters.length + 8, ...control(0x20), ...control(0x2e), ...control(0x70), ...letters, ...control(0x2f));
  }
  const oddParity = (byte) => (byte.toString(2).replaceAll("0", "").length % 2 ? byte : byte | 0x80);
  const caption = (pair) => Buffer.from([6, 4, 14, 0xb5, 0, 0x31, ...Buffer.from("GA94"), 3, 0x41, 0xff, 0xfc, ...pair.map(oddParity), 0xff, 0x80]);
  let frame = 0;
  const captioned = nalUnits(readFileSync(bare)).flatMap((unit) => {
    const isPicture = [1, 5].includes(unit[0] & 0x1f);
    return isPicture ? [START_CODE, caption(pairs[frame++]), START_CODE, unit] : [START_CODE, unit];
  });
  if (frame !== pairs.length) throw new Error(`captioned ${frame} pictures of ${pairs.length}`);
  const stream = join(scratch, "captioned.h264");
  writeFileSync(stream, Buffer.concat(captioned));
  await ffmpeg(["-r", String(rate), "-i", stream, ...tone(seconds), "-map", "0:v", "-map", "1:a", "-c:v", "copy", ...AAC, "-shortest", out]);
}

/** Two generations on one set of PIDs: 40 to 70 s, then 0 to 30 s. */
async function splice({ out, scratch }) {
  const parts = [];
  for (const offset of [40, 0]) {
    const part = join(scratch, `from-${offset}.ts`);
    await ffmpeg([...picture("1920x804", 24, 30), ...tone(30), ...h264(24, "2M"), ...AAC, "-output_ts_offset", String(offset), part]);
    parts.push(readFileSync(part));
  }
  writeFileSync(out, Buffer.concat(parts));
}

/** The committed dual-layer stream with a profile 7 RPU in every picture, in an MP4 whose sample entry declares profile 7. */
async function dolbyVision7({ out, scratch }) {
  const reference = readFileSync(join(STORED, "dolbyvision-rpu/fel_orig.bin"));
  const payload = reference.subarray(reference.indexOf(Buffer.from([0x19, 0x08])));
  const rpu = Buffer.concat([Buffer.from([0x7c, 0x01]), payload]);
  const units = nalUnits(readFileSync(join(STORED, "dolbyvision-p7-dual-layer.hevc")));
  const stream = join(scratch, "p7.hevc");
  writeFileSync(stream, Buffer.concat(units.flatMap((unit) => [START_CODE, ((unit[0] >> 1) & 0x3f) === 62 ? rpu : unit])));
  const bare = join(scratch, "bare.mp4");
  await ffmpeg(["-fflags", "+genpts", "-r", "24", "-i", stream, "-c", "copy", "-bsf:v", "setts=pts=N:dts=N", "-tag:v", "hvc1", bare]);

  const file = readFileSync(bare);
  const record = Buffer.alloc(32);
  record.writeUInt32BE(32, 0);
  record.write("dvcC", 4);
  record[8] = 1;
  const [profile, level, compatibility] = [7, 1, 6];
  record.writeUInt16BE((profile << 9) | (level << 3) | 0b111, 10);
  record[12] = compatibility << 4;
  // moov is the last box, so a box added inside it moves no sample offset.
  const headers = { moov: 8, trak: 8, mdia: 8, minf: 8, stbl: 8, stsd: 16, hvc1: 0 };
  let [from, to] = [0, file.length];
  for (const [type, header] of Object.entries(headers)) {
    let at = from;
    while (at < to && file.toString("latin1", at + 4, at + 8) !== type) at += file.readUInt32BE(at);
    if (at >= to) throw new Error(`no ${type} box`);
    const size = file.readUInt32BE(at);
    if (type === "moov" && at + size !== file.length) throw new Error("moov is not the last box");
    file.writeUInt32BE(size + record.length, at);
    [from, to] = [at + header, at + size];
  }
  writeFileSync(out, Buffer.concat([file.subarray(0, to), record, file.subarray(to)]));
}

async function typesetAss({ out, scratch }) {
  const sample = join(scratch, "sample.mkv");
  await download("https://samples.ffmpeg.org/sub/softrotor-fancy.mkv", "8ca536475460db497240977b723f0e50a9b2c1ee16a4ebdcfbc34634af6a181f", sample);
  await ffmpeg(["-i", sample, "-map", "0", "-c", "copy", "-metadata:s:s:0", "language=eng", "-disposition:s:0", "default", out]);
}

async function fansubSsa({ out, scratch }) {
  const [sample, script] = [join(scratch, "sample.ssa"), join(scratch, "generated.ssa")];
  await download("http://fate-suite.ffmpeg.org/sub/a9-misc.ssa", "634c3d1e8a99d8049bbfe0a48326b3cd1884fef1688e3b086658748e0a3de1d8", sample);
  writeFileSync(script, ssaScript(60));
  const inputs = ["-f", "lavfi", "-i", "color=c=0x101018:size=1280x720:rate=24:duration=60", ...tone(60), "-i", script, "-i", sample];
  const maps = ["-map", "0:v", "-map", "1:a", "-map", "2:s", "-map", "3:s"];
  const tags = ["-metadata:s:s:0", "language=eng", "-disposition:s:0", "default", "-metadata:s:a:0", "language=eng", "-metadata:s:s:1", "language=spa", "-disposition:s:1", "0"];
  await ffmpeg([...inputs, ...maps, "-c:v", "libx264", "-preset", "veryfast", "-crf", "30", "-pix_fmt", "yuv420p", ...AAC, "-c:s", "copy", ...tags, "-t", "60", out]);
}

/** 769 channels and 79,138 programmes in exactly 75,590,619 bytes of XMLTV. */
async function guide({ out }) {
  const [channels, programmes, bytes] = [769, 79_138, 75_590_619];
  const words = "harbor evening signal museum river orchestra detective kitchen summit café journey archive weather championship señor midnight garden & <live>".split(" ");
  let state = 2026;
  const random = (limit) => {
    state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
    return (state >> 8) % limit;
  };
  const escape = (text) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  const phrase = (count) => escape(Array.from({ length: count }, () => words[random(words.length)]).join(" "));
  const stamp = (ms) => `${new Date(ms).toISOString().replace(/\D/g, "").slice(0, 14)} +0000`;
  const parts = ['<?xml version="1.0" encoding="UTF-8"?>\n<tv generator-info-name="tomo-engine-tests">\n'];
  for (let c = 0; c < channels; c++) parts.push(`  <channel id="channel-${c}.test">\n    <display-name>Channel ${c}</display-name>\n    <icon src="http://127.0.0.1/${c}.png"/>\n  </channel>\n`);
  for (let c = 0, made = 0; c < channels; c++) {
    let at = Date.UTC(2026, 9, 1);
    const count = Math.floor(programmes / channels) + (c < programmes % channels ? 1 : 0);
    for (let p = 0; p < count; p++, made++) {
      const end = at + (1 + random(4)) * 1_800_000;
      parts.push(
        `  <programme start="${stamp(at)}" stop="${stamp(end)}" channel="channel-${c}.test">\n    <title lang="en">${phrase(3)} ${made}</title>\n    <sub-title lang="en">${phrase(4)}</sub-title>\n` +
          `    <desc lang="en">${phrase(68)}</desc>\n    <category lang="en">${words[random(8)]}</category>\n    <episode-num system="onscreen">S${1 + random(20)}E${1 + random(24)}</episode-num>\n  </programme>\n`,
      );
      at = end;
    }
  }
  const [body, close] = [Buffer.from(parts.join("")), "</tv>\n"];
  const padding = bytes - body.length - close.length - "<!---->".length;
  if (padding < 0) throw new Error(`the guide is ${-padding} bytes over`);
  writeFileSync(out, gzipSync(Buffer.concat([body, Buffer.from(`<!--${" ".repeat(padding)}-->${close}`)])));
}

/** 10,919 channels, with the attribute, group and header shapes public playlists carry. */
async function playlist({ out }) {
  const lines = ['#EXTM3U x-tvg-url="http://127.0.0.1/guide.xml.gz"'];
  for (let n = 0; n < 10_919; n++) {
    lines.push(`#EXTINF:-1 tvg-id="channel-${n}.test" tvg-logo="http://127.0.0.1/logos/${n}.png" group-title="${["News", "Sports;Local", "Movies, Classic", ""][n % 4]}",Channel ${n} (1080p)`);
    if (n % 25 === 0) lines.push("#EXTVLCOPT:http-user-agent=Mozilla/5.0 (Test)", "#EXTVLCOPT:http-referrer=http://127.0.0.1/");
    lines.push(`http://127.0.0.1/live/${n}/index.m3u8`);
  }
  writeFileSync(out, `${lines.join("\n")}\n`);
}

/** Repeats a clip by copy until it is `seconds` long. */
const repeat = (clip, times, seconds, more, out) => ffmpeg(["-stream_loop", String(times), "-i", clip, "-map", "0", "-c", "copy", ...more, ...(seconds ? ["-t", String(seconds)] : []), out]);

const HDR10 = "colorprim=bt2020:transfer=smpte2084:colormatrix=bt2020nc";

const RECIPES = {
  "captions.ts": captions,
  "teletext.ts": ({ out }) =>
    ffmpeg([
      ...picture("640x360", 25, 54),
      ...tone(54),
      ...tone(54, 880),
      ...["-i", join(STORED, "teletext-subtitles.mpegts"), "-map", "0:v", "-map", "1:a", "-map", "2:a", "-map", "3:0", ...h264(25, "300k")],
      ...["-c:a", "ac3", "-b:a", "96k", "-c:s", "copy", "-metadata:s:a:0", "language=ita", "-metadata:s:a:1", "language=eng", "-t", "54", out],
    ]),
  // The first subtitle lands after the opening keyframe, where a joined channel can show it.
  "dvb.ts": ({ out }) =>
    ffmpeg([...picture("720x480", 25, 10), "-itsoffset", "1", "-i", join(STORED, "pgs-track.sup"), "-map", "0:v", "-map", "1:s", ...h264(25, "200k"), "-c:s", "dvbsub", "-t", "10", out]),
  "long-gop.ts": ({ out }) => ffmpeg([...picture("1280x720", 25, 60), ...tone(60), ...h264(250, "1500k"), ...AAC, out]),
  "uneven-gop.ts": ({ out }) => ffmpeg([...picture("1280x544", 24, 48), ...tone(48), ...h264(1000, "1500k"), "-force_key_frames", "0,5,12,17,24,29,36,41", "-c:a", "ac3", "-b:a", "192k", out]),
  "two-aac.ts": ({ out }) =>
    ffmpeg([
      ...picture("1024x576", 25, 46),
      ...tone(46),
      ...tone(46, 880, 22050),
      ...["-map", "0:v", "-map", "1:a", "-map", "2:a", ...h264(50, "1M"), "-c:a", "aac", "-b:a", "64k", "-ac:a:0", "2", "-ar:a:0", "48000", "-ac:a:1", "1", "-ar:a:1", "22050"],
      ...["-metadata:s:a:1", "language=eng", out],
    ]),
  "splice.ts": splice,
  "he-aac.ts": ({ out }) => ffmpeg([...picture("640x360", 25, 40), ...tone(40), ...h264(50, "500k"), "-c:a", "aac_at", "-profile:a", "4", "-b:a", "64k", "-ar", "48000", "-ac", "2", out]),
  "channel-high.ts": ({ out }) => ffmpeg([...picture("1280x720", 25, 60), ...tone(60), ...h264(50, "2M"), ...AAC, out]),
  "channel-low.ts": ({ out }) => ffmpeg([...picture("640x360", 25, 60), ...tone(60), ...h264(50, "500k"), "-profile:v", "high", "-level", "3.0", ...AAC, out]),
  "film.mkv": ({ out }) =>
    ffmpeg([...picture("1280x720", 24, 120), ...tone(120), ...h264(48, "3M"), "-map", "0:v", "-map", "1:a", "-c:a", "ac3", "-b:a", "192k", "-metadata:s:a:0", "language=eng", out]),
  "recording.ts": async ({ out, scratch }) => {
    const clip = join(scratch, "clip.ts");
    await ffmpeg([...picture("1920x1080", 25, 30), ...tone(30), ...h264(50, "1800k"), "-maxrate", "2M", "-bufsize", "4M", ...AAC, clip]);
    await repeat(clip, 54, 1620, [], out);
  },
  // Closed GOPs: an open one's leading pictures need the GOP before them, so its segments cannot decode alone.
  "long-film.mkv": ({ out }) => {
    const video = ["-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-b:v", "1M", "-bf", "3", "-x264-params", "keyint=240:min-keyint=240:scenecut=0:open-gop=0"];
    return ffmpeg([...picture("854x480", 24, 1600), ...tone(1600), ...video, "-c:a", "ac3", "-b:a", "192k", out]);
  },
  "full-length.mp4": async ({ out, scratch }) => {
    const clip = join(scratch, "clip.mp4");
    const video = ["-pix_fmt", "yuv420p10le", "-c:v", "libx265", "-preset", "ultrafast", "-x265-params", `log-level=error:keyint=48:open-gop=1:${HDR10}`, "-tag:v", "hvc1"];
    await ffmpeg([...picture("640x360", 24, 60), ...tone(60), "-map", "0:v", "-map", "1:a", "-map", "1:a", ...video, "-c:a:0", "aac", "-c:a:1", "eac3", clip]);
    await repeat(clip, 110, 6629, ["-tag:v", "hvc1"], out);
  },
  "hdr-4k.mkv": async ({ out, scratch }) => {
    const clip = join(scratch, "clip.mkv");
    const video = ["-pix_fmt", "yuv420p10le", "-c:v", "libx265", "-preset", "ultrafast", "-x265-params", `log-level=error:keyint=48:bitrate=60000:${HDR10}`];
    await ffmpeg([...picture("3840x2160", "24000/1001", 6), ...tone(6), ...video, "-c:a", "flac", "-ac", "2", clip]);
    await repeat(clip, 24, 0, [], out);
  },
  "dolby-vision-7.mp4": dolbyVision7,
  "T99 REMUX H264 ASS real.mkv": typesetAss,
  "T100 REMUX H264 SSA real.mkv": fansubSsa,
  "guide.xml.gz": guide,
  "playlist.m3u": playlist,
  "jellyfin.tar.xz": ({ out }) =>
    download("https://repo.jellyfin.org/files/server/macos/stable/v12.4/arm64/jellyfin_12.4-arm64.tar.xz", "c107d4e0d85e8ba12924c9114d2a8ad43e9d83540a67923dbef788b93311fe2d", out),
};

// A recipe that changes, or a helper it calls, names a new file.
const HELPERS = [picture, tone, h264, AAC, nalUnits, repeat, HDR10, ssaScript].map(String).join();
const keyOf = (name) => createHash("sha256").update(`${HELPERS}${RECIPES[name]}`).digest("hex").slice(0, 10);

/** Builds what the cache lacks and returns the path of each name. */
export async function buildFixtures(names, log = console.log) {
  const paths = {};
  const missing = [];
  for (const name of new Set(names)) {
    if (!RECIPES[name]) throw new Error(`no recipe for ${name}`);
    paths[name] = join(CACHE, keyOf(name), name);
    if (!existsSync(paths[name])) missing.push(name);
  }
  mkdirSync(CACHE, { recursive: true });
  const build = async (name) => {
    const started = Date.now();
    const scratch = mkdtempSync(join(CACHE, "building-"));
    try {
      const out = join(scratch, name);
      await RECIPES[name]({ out, scratch });
      for (const key of readdirSync(CACHE)) {
        if (existsSync(join(CACHE, key, name)) && !key.startsWith("building-")) rmSync(join(CACHE, key), { recursive: true });
      }
      mkdirSync(dirname(paths[name]), { recursive: true });
      renameSync(out, paths[name]);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
    log(`[fixtures] ${name} built in ${((Date.now() - started) / 1000).toFixed(1)} s`);
  };
  const next = async () => {
    for (let name = missing.shift(); name; name = missing.shift()) await build(name);
  };
  await Promise.all([next(), next(), next()]);
  return paths;
}
