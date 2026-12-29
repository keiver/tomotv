// Loopback origins for the engine's live tests: a paced transport stream, a sliding HLS window, a DASH channel and plain files.

import { spawn, spawnSync } from "node:child_process";
import { closeSync, createReadStream, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, writeSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, extname, join } from "node:path";
import { FFMPEG, FFPROBE } from "./engine-fixtures.mjs";

const PACKET = 188;
const CHUNK = PACKET * 64;
const M3U8 = "application/vnd.apple.mpegurl";
const CONTENT_TYPE = { ".ts": "video/mp2t", ".mpd": "application/dash+xml", ".m4s": "video/iso.segment", ".mp4": "video/mp4", ".mkv": "video/x-matroska" };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function programClock(data, at) {
  if (!(data[at + 3] & 0x20) || data[at + 4] < 7 || !(data[at + 5] & 0x10)) return null;
  const base = data[at + 6] * 2 ** 25 + data[at + 7] * 2 ** 17 + data[at + 8] * 2 ** 9 + data[at + 9] * 2 + (data[at + 10] >> 7);
  return base / 90000 + (((data[at + 10] & 1) << 8) | data[at + 11]) / 27e6;
}

/** Send times for each chunk of a transport stream, read off its PCRs. A PCR that steps back opens a new section. */
export function schedule(data) {
  if (data.length % PACKET) throw new Error("incomplete transport packet");
  const sections = [];
  for (let at = 0; at < data.length; at += PACKET) {
    if (data[at] !== 0x47) throw new Error(`lost transport stream sync at ${at}`);
    const seconds = programClock(data, at);
    if (seconds === null) continue;
    const open = sections.at(-1);
    if (!open || seconds <= open.at(-1).seconds) sections.push([{ at, seconds }]);
    else open.push({ at, seconds });
  }
  if (!sections.length || sections.some((marks) => marks.length < 2)) throw new Error("missing program clock references");

  const chunks = [];
  let origin = 0;
  sections.forEach((marks, i) => {
    const from = i ? marks[0].at : 0;
    const to = sections[i + 1]?.[0].at ?? data.length;
    const clock = (at, a, b) => a.seconds + ((at - a.at) * (b.seconds - a.seconds)) / (b.at - a.at);
    const start = clock(from, marks[0], marks[1]);
    let m = 1;
    for (let at = from; at < to; at += CHUNK) {
      while (m < marks.length - 1 && at > marks[m].at) m++;
      chunks.push({ due: origin + clock(at, marks[m - 1], marks[m]) - start, from: at, to: Math.min(at + CHUNK, to) });
    }
    origin += clock(to, marks.at(-2), marks.at(-1)) - start;
  });
  return { seconds: origin, chunks };
}

/** Loops a transport stream to one reader at its own clock, from its first packet. */
function pacedStream(file) {
  const data = readFileSync(file);
  const { seconds, chunks } = schedule(data);
  return async (_, response) => {
    response.writeHead(200, { "Content-Type": "video/mp2t" });
    const opened = performance.now();
    for (let loop = 0; !response.destroyed; loop++) {
      for (const { due, from, to } of chunks) {
        const ahead = opened + (loop * seconds + due) * 1000 - performance.now();
        if (ahead > 0) await sleep(ahead);
        if (response.destroyed) return;
        if (!response.write(data.subarray(from, to))) await new Promise((resolve) => response.once("drain", resolve).once("close", resolve));
      }
    }
  };
}

/** A file served whole or by byte range. */
function rangedFile(file) {
  const size = statSync(file).size;
  const type = CONTENT_TYPE[extname(file)] ?? "application/octet-stream";
  return (request, response) => {
    const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers.range ?? "");
    const start = range ? Number(range[1]) : 0;
    const end = range?.[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
    if (start >= size) return response.writeHead(416, { "Content-Range": `bytes */${size}` }).end();
    response.writeHead(range ? 206 : 200, {
      "Content-Type": type,
      "Accept-Ranges": "bytes",
      "Content-Length": end - start + 1,
      ...(range ? { "Content-Range": `bytes ${start}-${end}/${size}` } : {}),
    });
    const body = createReadStream(file, { start, end });
    response.on("close", () => body.destroy());
    body.pipe(response);
  };
}

const IDLE_MS = 15_000;
const WINDOW = 6;

/**
 * A live HLS channel over files cut once: every playlist read lists the segments the clock has reached. The clock starts
 * again after 15 s without a reader, so each test joins the channel at the same point, a window into its program.
 */
function slidingChannel({ variants, captions = false, refuseSegments = false }) {
  const dir = mkdtempSync(join(tmpdir(), "tomo-live-"));
  const cut = variants.map(({ name, file, attributes }) => {
    mkdirSync(join(dir, name));
    const args = ["-v", "error", "-i", file, "-c", "copy", "-f", "hls", "-hls_time", "4", "-hls_list_size", "0", "-hls_segment_filename", join(dir, name, "%d.ts"), join(dir, name, "all.m3u8")];
    const run = spawnSync(FFMPEG, args, { encoding: "utf8" });
    if (run.status !== 0) throw new Error(`could not cut ${basename(file)}: ${run.stderr}`);
    const seconds = [...readFileSync(join(dir, name, "all.m3u8"), "utf8").matchAll(/#EXTINF:([\d.]+)/g)].map((m) => Number(m[1]));
    return { name, attributes, seconds };
  });
  const grid = cut[0].seconds;
  if (cut.some((variant) => variant.seconds.length !== grid.length)) throw new Error("the variants do not share one segment grid");
  const starts = grid.reduce((at, seconds) => [...at, at.at(-1) + seconds], [0]);
  const total = starts.at(-1);
  const startOf = (n) => Math.floor(n / grid.length) * total + starts[n % grid.length];
  const probe = spawnSync(FFPROBE, ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=start_pts", "-of", "csv=p=0", join(dir, cut[0].name, "0.ts")], { encoding: "utf8" });
  const firstPts = parseInt(probe.stdout, 10);
  if (!Number.isFinite(firstPts)) throw new Error("the cut segments carry no timestamps");

  let epoch = 0;
  let lastRead = -Infinity;
  const playlist = (uri) => {
    const now = Date.now();
    if (now - lastRead > IDLE_MS) epoch = now - startOf(2 * WINDOW) * 1000;
    lastRead = now;
    let last = 0;
    while (startOf(last + 2) <= (now - epoch) / 1000) last++;
    const first = Math.max(0, last - WINDOW + 1);
    const lines = [
      "#EXTM3U",
      "#EXT-X-VERSION:3",
      `#EXT-X-TARGETDURATION:${Math.round(Math.max(...grid))}`,
      `#EXT-X-MEDIA-SEQUENCE:${first}`,
      `#EXT-X-DISCONTINUITY-SEQUENCE:${Math.floor(first / grid.length)}`,
    ];
    for (let n = first; n <= last; n++) {
      if (n > first && n % grid.length === 0) lines.push("#EXT-X-DISCONTINUITY");
      lines.push(`#EXT-X-PROGRAM-DATE-TIME:${new Date(epoch + startOf(n) * 1000).toISOString()}`, `#EXTINF:${grid[n % grid.length].toFixed(6)},`, uri(n));
    }
    return `${lines.join("\n")}\n`;
  };
  const master = [
    "#EXTM3U",
    ...(captions ? ['#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="English",LANGUAGE="en",DEFAULT=NO,AUTOSELECT=YES,URI="captions.m3u8"'] : []),
    ...cut.flatMap(({ name, attributes }) => [`#EXT-X-STREAM-INF:${attributes}${captions ? ',SUBTITLES="subs"' : ""}`, `${name}.m3u8`]),
  ].join("\n");
  const caption = (n) => `WEBVTT\nX-TIMESTAMP-MAP=MPEGTS:${firstPts + Math.round(starts[n % grid.length] * 90000)},LOCAL:00:00:00.000\n\n00:00:00.500 --> 00:00:03.500\ncaption ${n}\n`;

  const handler = (_, response, path) => {
    const text = (body, type) => response.writeHead(200, { "Content-Type": type, "Cache-Control": "no-cache" }).end(body);
    if (path === "master.m3u8") return text(`${master}\n`, M3U8);
    if (captions && path === "captions.m3u8")
      return text(
        playlist((n) => `captions-${n}.vtt`),
        M3U8,
      );
    const vtt = /^captions-(\d+)\.vtt$/.exec(path);
    if (captions && vtt) return text(caption(Number(vtt[1])), "text/vtt");
    const variant = cut.find(({ name }) => path === `${name}.m3u8`);
    if (variant)
      return text(
        playlist((n) => `${variant.name}-${n}.ts`),
        M3U8,
      );
    const segment = /^(\w+)-(\d+)\.ts$/.exec(path);
    if (!segment || !cut.some(({ name }) => name === segment[1])) return response.writeHead(404).end();
    if (refuseSegments) return response.writeHead(403).end();
    return rangedFile(join(dir, segment[1], `${Number(segment[2]) % grid.length}.ts`))(_, response);
  };
  return { handler, stop: () => rmSync(dir, { recursive: true, force: true }) };
}

/** A live DASH channel, muxed by ffmpeg while it has a reader. */
function dashChannel(file) {
  let dir;
  let muxer;
  let lastRead = 0;
  const stop = () => {
    muxer?.kill("SIGKILL");
    muxer = undefined;
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  };
  const watch = setInterval(() => muxer && Date.now() - lastRead > IDLE_MS && stop(), 1000);
  const handler = async (request, response, path) => {
    lastRead = Date.now();
    if (!muxer) {
      dir = mkdtempSync(join(tmpdir(), "tomo-dash-"));
      const args = [
        "-v",
        "error",
        "-stream_loop",
        "-1",
        "-re",
        "-i",
        file,
        "-c",
        "copy",
        "-tag:v",
        "avc1",
        "-tag:a",
        "mp4a",
        "-f",
        "dash",
        "-seg_duration",
        "2",
        "-window_size",
        "8",
        "-extra_window_size",
        "8",
        "-use_timeline",
        "1",
        join(dir, "live.mpd"),
      ];
      muxer = spawn(FFMPEG, args, { stdio: ["ignore", "ignore", "inherit"] });
    }
    const name = basename(path);
    for (let i = 0; name === "live.mpd" && i < 100; i++) {
      if (existsSync(join(dir, name)) && /<S [^>]*r="[1-9]|(<S [^>]*>\s*){3}/.test(readFileSync(join(dir, name), "utf8"))) break;
      await sleep(200);
      lastRead = Date.now();
    }
    if (!dir || !existsSync(join(dir, name))) return response.writeHead(404).end();
    return rangedFile(join(dir, name))(request, response);
  };
  return {
    handler,
    stop: () => {
      clearInterval(watch);
      stop();
    },
  };
}

/** One loopback server; `/name/...` goes to the route of that name. `log` is a file that takes a line as each request arrives and as it ends. */
export async function startOrigins({ log } = {}) {
  const routes = new Map();
  const stops = [];
  let record = log ? openSync(log, "w") : null;
  const note = (text) => record !== null && writeSync(record, `${new Date().toISOString()} ${text}\n`);
  const server = createServer((request, response) => {
    const arrived = Date.now();
    note(`> ${request.method} ${request.url}`);
    response.on("close", () => note(`< ${response.headersSent ? response.statusCode : "unanswered"} ${request.url} ${Date.now() - arrived} ms`));
    const [, name, ...rest] = decodeURIComponent((request.url ?? "/").split("?")[0]).split("/");
    const route = routes.get(name);
    if (!route) return response.writeHead(404).end();
    Promise.resolve(route(request, response, rest.join("/"))).catch((error) => {
      console.error(`[origin] ${request.url}: ${error.message}`);
      note(`! ${request.url}: ${error.message}`);
      response.destroy();
    });
  });
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const mount = (name, { handler, stop }, entry) => {
    routes.set(name, handler);
    if (stop) stops.push(stop);
    return `${base}/${name}/${entry}`;
  };
  return {
    base,
    paced: (name, file) => mount(name, { handler: pacedStream(file) }, "live.ts"),
    file: (name, file) => mount(name, { handler: rangedFile(file) }, basename(file)),
    hls: (name, channel) => mount(name, slidingChannel(channel), "master.m3u8"),
    dash: (name, file) => mount(name, dashChannel(file), "live.mpd"),
    stop() {
      for (const stop of stops) stop();
      server.closeAllConnections();
      server.close();
      if (record !== null) closeSync(record);
      record = null;
    },
  };
}
