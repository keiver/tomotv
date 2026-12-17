// The playback suite's five live channels, generated from local fixtures and served on the LAN address.

import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { networkInterfaces, tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { startHlsOrigin, startSplicedOrigin } from "./lib/hls-origin.mjs";

const ROOT = process.env.JELLYFIN_FIXTURE_ROOTS?.split(",")[0].trim() || join(process.env.HOME, "Movies/development-videos");
const fx = (name) => join(ROOT, name);
export const LIVE_SOURCE_FILES = ["T09 REMUX multi-audio.mkv", "T11 REMUX H264 AAC.mkv", "T24 DEVTC MPEG2 MP2 TS.ts"].map(fx);
const M3U_PORT = 19210;
const LAN = Object.values(networkInterfaces())
  .flat()
  .find((i) => i.family === "IPv4" && !i.internal)?.address;

// The HLS muxer cuts only on a keyframe: without these a 20s loop is one 20s segment.
const KEYFRAME_EVERY_2S = ["-force_key_frames", "expr:gte(t,n_forced*2)"];

const CHANNELS = [
  {
    id: "L01",
    name: "Tomo HEVC 1080p",
    port: 19211,
    prep: (out) => [
      [
        "-i",
        fx("T11 REMUX H264 AAC.mkv"),
        "-t",
        "20",
        "-map",
        "0:v:0",
        "-map",
        "0:a:0",
        "-vf",
        "scale=1920:1080",
        "-c:v",
        "libx265",
        "-preset",
        "ultrafast",
        ...KEYFRAME_EVERY_2S,
        "-tag:v",
        "hvc1",
        "-c:a",
        "aac",
        "-f",
        "mpegts",
        out,
      ],
    ],
    origin: (src) => ({ source: src, encode: ["-c", "copy"] }),
  },
  {
    id: "L02",
    name: "Tomo H264 TS",
    port: 19212,
    prep: (out) => [
      ["-i", fx("T11 REMUX H264 AAC.mkv"), "-t", "20", "-map", "0:v:0", "-map", "0:a:0", "-c:v", "libx264", "-preset", "ultrafast", ...KEYFRAME_EVERY_2S, "-c:a", "copy", "-f", "mpegts", out],
    ],
    origin: (src) => ({ source: src, encode: ["-c", "copy"] }),
  },
  {
    id: "L03",
    name: "Tomo Audio Group",
    port: 19213,
    prep: (out) => [["-i", fx("T09 REMUX multi-audio.mkv"), "-t", "20", "-map", "0:v:0", "-map", "0:a:0", "-c", "copy", out]],
    origin: (src) => ({
      source: src,
      encode: ["-map", "0:v:0", "-map", "0:a:0", "-c:v", "copy", "-c:a", "aac"],
      varStreamMap: "v:0,agroup:aud a:0,agroup:aud,default:yes",
    }),
  },
  {
    id: "L04",
    name: "Tomo Discontinuity",
    port: 19214,
    prep: (out) => {
      const src = fx("T24 DEVTC MPEG2 MP2 TS.ts");
      return [
        ["-i", src, "-t", "10", "-map", "0:v:0", "-map", "0:a:0", "-c", "copy", "-output_ts_offset", "40", "-f", "mpegts", out.replace(/\.ts$/, ".a.ts")],
        ["-i", src, "-t", "10", "-map", "0:v:0", "-map", "0:a:0", "-c", "copy", "-copyts", "-mpegts_copyts", "1", "-f", "mpegts", out.replace(/\.ts$/, ".b.ts")],
      ];
    },
    origin: (src) => ({ parts: [src.replace(/\.ts$/, ".a.ts"), src.replace(/\.ts$/, ".b.ts")] }),
  },
  {
    id: "L05",
    name: "Tomo Multi-Variant",
    port: 19215,
    prep: (out) => [
      [
        "-i",
        fx("T11 REMUX H264 AAC.mkv"),
        "-t",
        "20",
        "-map",
        "0:v:0",
        "-map",
        "0:v:0",
        "-map",
        "0:a:0",
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        ...KEYFRAME_EVERY_2S,
        "-filter:v:0",
        "scale=1280:720",
        "-b:v:0",
        "2500k",
        "-maxrate:v:0",
        "2500k",
        "-bufsize:v:0",
        "2500k",
        "-filter:v:1",
        "scale=640:360",
        "-b:v:1",
        "800k",
        "-maxrate:v:1",
        "800k",
        "-bufsize:v:1",
        "800k",
        "-c:a",
        "aac",
        "-f",
        "mpegts",
        out,
      ],
    ],
    // A copy carries no bitrate, so the master's BANDWIDTH is declared here, above each capped encode.
    origin: (src) => ({
      source: src,
      encode: ["-map", "0:v:0", "-map", "0:v:1", "-map", "0:a:0", "-c", "copy", "-b:v:0", "3000k", "-b:v:1", "1000k", "-b:a", "160k"],
      varStreamMap: "v:0,agroup:aud a:0,agroup:aud,default:yes v:1,agroup:aud",
    }),
  },
];

export const LIVE_CHANNEL_NAMES = CHANNELS.map((channel) => channel.name);

function ffmpeg(args) {
  const r = spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args], { stdio: ["ignore", "ignore", "inherit"] });
  if (r.status !== 0) throw new Error(`ffmpeg failed (${r.status}): ${args.join(" ")}`);
}

function prepSource(channel, scratch) {
  const out = join(scratch, `${channel.id}.ts`);
  for (const step of channel.prep(out)) ffmpeg(step);
  return out;
}

export async function startLiveChannels({ only, advertise = LAN } = {}) {
  if (!advertise) throw new Error("no LAN address for the live channels; pass advertise");
  const scratch = mkdtempSync(join(tmpdir(), "tomo-live-"));
  const wanted = only ? CHANNELS.filter((c) => only.includes(c.id)) : CHANNELS;
  const started = [];
  try {
    for (const c of wanted) {
      const src = prepSource(c, scratch);
      const options = { port: c.port, hlsTime: 4, listSize: 6, bind: "0.0.0.0", advertise, ...c.origin(src) };
      const origin = await (options.parts ? startSplicedOrigin(options) : startHlsOrigin(options));
      started.push({ id: c.id, name: c.name, ...origin });
    }
  } catch (e) {
    await Promise.all(started.map((s) => s.stop()));
    rmSync(scratch, { recursive: true, force: true });
    throw e;
  }

  // A Jellyfin m3u tuner reads one playlist naming every channel.
  const m3u = `#EXTM3U\n${started.map((s) => `#EXTINF:-1 tvg-id="tomo.${s.id}" tvg-name="${s.name}" group-title="Tomo",${s.name}\n${s.url}\n`).join("")}`;
  const m3uServer = createServer((_, res) => res.writeHead(200, { "Content-Type": "audio/x-mpegurl" }).end(m3u));
  await new Promise((ok, bad) => m3uServer.once("error", bad).listen(M3U_PORT, "0.0.0.0", ok));

  return {
    channels: started.map(({ id, name, url }) => ({ id, name, url })),
    m3uUrl: `http://${advertise}:${M3U_PORT}/live.m3u`,
    async stop() {
      await new Promise((ok) => m3uServer.close(ok));
      await Promise.all(started.map((s) => s.stop()));
      rmSync(scratch, { recursive: true, force: true });
    },
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const onlyArg = args.indexOf("--only");
  const only = onlyArg >= 0 ? args[onlyArg + 1].split(",") : undefined;
  const rig = await startLiveChannels({ only });
  for (const c of rig.channels) console.log(`${c.id}  ${c.url}`);

  if (args.includes("--check")) {
    let bad = 0;
    for (const c of rig.channels) {
      const m = await (await fetch(c.url)).text();
      const ok = /#EXTM3U/.test(m) && !/#EXT-X-ENDLIST/.test(m) && !/#EXT-X-PLAYLIST-TYPE/.test(m);
      console.log(`${c.id}  ${ok ? "OK" : "BAD"}  ${m.split("\n")[0]}`);
      if (!ok) bad++;
    }
    await rig.stop();
    process.exit(bad ? 1 : 0);
  } else {
    process.on("SIGINT", async () => {
      await rig.stop();
      process.exit(0);
    });
  }
}
