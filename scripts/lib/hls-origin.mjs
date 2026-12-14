// Loops a local file into a sliding HLS playlist and serves it over HTTP.

import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { createReadStream, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join, normalize, resolve, sep } from "node:path";

const CONTENT_TYPE = {
  ".m3u8": "application/vnd.apple.mpegurl",
  ".ts": "video/mp2t",
  ".m4s": "video/iso.segment",
  ".mp4": "video/mp4",
};

// Resolves once the playlist exists, so a reader never sees an empty window.
export async function startHlsOrigin(opts) {
  const { source, port, encode = ["-c", "copy"], hlsTime = 4, listSize = 6, segmentType = "mpegts", varStreamMap, master = "master.m3u8", bind = "127.0.0.1", advertise = "127.0.0.1" } = opts;

  if (!source || !existsSync(source)) throw new Error(`hls-origin: source not found: ${source}`);
  if (!port) throw new Error("hls-origin: port is required");

  const dir = mkdtempSync(join(tmpdir(), "tomo-hls-"));
  const ext = segmentType === "fmp4" ? "m4s" : "ts";

  const hlsFlags = "delete_segments+append_list+omit_endlist+program_date_time";
  const args = ["-hide_banner", "-loglevel", "error", "-stream_loop", "-1", "-re", "-i", source, ...encode];

  let playlistPath;
  let url;
  if (varStreamMap) {
    // Multi-variant / separate audio group: per-variant subdirs under a master playlist.
    args.push(
      "-var_stream_map",
      varStreamMap,
      "-master_pl_name",
      master,
      "-hls_segment_filename",
      join(dir, `v%v/seg%d.${ext}`),
      "-f",
      "hls",
      "-hls_time",
      String(hlsTime),
      "-hls_list_size",
      String(listSize),
      "-hls_flags",
      hlsFlags,
      "-hls_segment_type",
      segmentType,
      join(dir, "v%v/index.m3u8"),
    );
    playlistPath = join(dir, master);
    url = `http://${advertise}:${port}/${master}`;
  } else {
    args.push(
      "-hls_segment_filename",
      join(dir, `seg%d.${ext}`),
      "-f",
      "hls",
      "-hls_time",
      String(hlsTime),
      "-hls_list_size",
      String(listSize),
      "-hls_flags",
      hlsFlags,
      "-hls_segment_type",
      segmentType,
      join(dir, "index.m3u8"),
    );
    playlistPath = join(dir, "index.m3u8");
    url = `http://${advertise}:${port}/index.m3u8`;
  }

  const ff = spawn("ffmpeg", args, { stdio: ["ignore", "ignore", "inherit"] });
  let ffExit = null;
  ff.on("exit", (code, signal) => {
    ffExit = signal || code;
  });
  // A caller that exits without stop() must not leave the encoder running.
  const killOnExit = () => ff.kill("SIGKILL");
  process.once("exit", killOnExit);

  const server = createServer((req, res) => {
    // Reject path traversal outside dir.
    const rel = normalize(decodeURIComponent((req.url || "/").split("?")[0])).replace(/^(\.\.(\/|\\|$))+/, "");
    const full = resolve(dir, "." + sep + rel);
    if (full !== dir && !full.startsWith(dir + sep)) {
      res.writeHead(403).end();
      return;
    }
    if (!existsSync(full)) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { "Content-Type": CONTENT_TYPE[extname(full)] || "application/octet-stream" });
    createReadStream(full).pipe(res);
  });

  await new Promise((ok, bad) => {
    server.once("error", bad);
    server.listen(port, bind, ok);
  });

  const deadline = Date.now() + 20000;
  while (!existsSync(playlistPath)) {
    if (ffExit !== null) {
      server.close();
      rmSync(dir, { recursive: true, force: true });
      throw new Error(`hls-origin: ffmpeg exited (${ffExit}) before writing ${playlistPath}`);
    }
    if (Date.now() > deadline) {
      await stop();
      throw new Error(`hls-origin: no playlist after 20s for ${source}`);
    }
    await sleep(200);
  }

  async function stop() {
    ff.kill("SIGKILL");
    await new Promise((ok) => server.close(ok));
    rmSync(dir, { recursive: true, force: true });
  }

  return { url, dir, stop };
}

// A live channel that splices: each part is cut into segments once, and the sliding playlist is
// written here per request, with EXT-X-DISCONTINUITY where one part gives way to the next.
export async function startSplicedOrigin({ parts, port, hlsTime = 4, listSize = 6, bind = "127.0.0.1", advertise = "127.0.0.1" }) {
  const dir = mkdtempSync(join(tmpdir(), "tomo-hls-"));
  const cycle = [];
  for (const [p, source] of parts.entries()) {
    const playlist = join(dir, `p${p}.m3u8`);
    const cut = spawnSync(
      "ffmpeg",
      [
        "-hide_banner",
        "-loglevel",
        "error",
        "-copyts",
        "-i",
        source,
        "-c",
        "copy",
        "-f",
        "hls",
        "-hls_time",
        String(hlsTime),
        "-hls_list_size",
        "0",
        "-hls_segment_filename",
        join(dir, `p${p}_%d.ts`),
        playlist,
      ],
      { stdio: ["ignore", "ignore", "inherit"] },
    );
    if (cut.status !== 0) {
      rmSync(dir, { recursive: true, force: true });
      throw new Error(`hls-origin: ffmpeg could not cut ${source}`);
    }
    const lines = readFileSync(playlist, "utf8").split("\n");
    lines.forEach((line, i) => {
      if (line.startsWith("#EXTINF:")) cycle.push({ file: join(dir, lines[i + 1].trim()), seconds: Number(line.slice(8).split(",")[0]), opensPart: !cycle.some((s) => s.part === p), part: p });
    });
  }
  const cycleSeconds = cycle.reduce((sum, s) => sum + s.seconds, 0);
  const startOf = (n) => Math.floor(n / cycle.length) * cycleSeconds + cycle.slice(0, n % cycle.length).reduce((sum, s) => sum + s.seconds, 0);
  // The clock starts a full window ago, so the first read already lists one.
  const epoch = Date.now() - startOf(listSize) * 1000;

  function playlistNow() {
    const elapsed = (Date.now() - epoch) / 1000;
    let last = 0;
    while (startOf(last + 2) <= elapsed) last++;
    const first = Math.max(0, last - listSize + 1);
    let removed = 0;
    for (let n = 1; n <= first; n++) if (cycle[n % cycle.length].opensPart) removed++;
    let out = `#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:${Math.ceil(Math.max(...cycle.map((s) => s.seconds)))}\n#EXT-X-MEDIA-SEQUENCE:${first}\n#EXT-X-DISCONTINUITY-SEQUENCE:${removed}\n`;
    for (let n = first; n <= last; n++) {
      const s = cycle[n % cycle.length];
      if (s.opensPart && n > first) out += "#EXT-X-DISCONTINUITY\n";
      out += `#EXT-X-PROGRAM-DATE-TIME:${new Date(epoch + startOf(n) * 1000).toISOString()}\n#EXTINF:${s.seconds.toFixed(6)},\nseg${n}.ts\n`;
    }
    return out;
  }

  const server = createServer((req, res) => {
    const name = (req.url || "/").split("?")[0].slice(1);
    const segment = /^seg(\d+)\.ts$/.exec(name);
    if (name === "index.m3u8") res.writeHead(200, { "Content-Type": CONTENT_TYPE[".m3u8"], "Cache-Control": "no-cache" }).end(playlistNow());
    else if (segment) {
      res.writeHead(200, { "Content-Type": CONTENT_TYPE[".ts"] });
      createReadStream(cycle[Number(segment[1]) % cycle.length].file).pipe(res);
    } else res.writeHead(404).end();
  });
  await new Promise((ok, bad) => {
    server.once("error", bad);
    server.listen(port, bind, ok);
  });

  return {
    url: `http://${advertise}:${port}/index.m3u8`,
    dir,
    async stop() {
      await new Promise((ok) => server.close(ok));
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
