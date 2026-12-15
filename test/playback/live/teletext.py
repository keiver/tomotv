#!/usr/bin/env python3
"""Replay the FFmpeg teletext capture using its MPEG-TS program clock."""

import argparse
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from ipaddress import ip_network, ip_address
from pathlib import Path

PACKET = 188
CHUNK = PACKET * 64


def schedule(data):
    """Interpolate send times between PCRs in this single-program recording."""
    if len(data) % PACKET:
        raise ValueError("Incomplete transport packet")
    marks = []
    for pos in range(0, len(data), PACKET):
        if data[pos] != 0x47:
            raise ValueError(f"Lost MPEG-TS sync at {pos}")
        if not (data[pos + 3] & 32 and data[pos + 4] >= 7 and data[pos + 5] & 16):
            continue
        field = int.from_bytes(data[pos + 6:pos + 12], "big")
        ticks = (field >> 15) * 300 + (field & 511)
        if marks and ticks <= marks[-1][1]:
            raise ValueError("Schedule each continuous section separately")
        marks.append((pos, ticks))
    if len(marks) < 2:
        raise ValueError("Missing program clock references")

    # Extrapolate the short head and tail using the nearest measured rate.
    def clock(pos, a, b):
        return a[1] + (pos - a[0]) * (b[1] - a[1]) / (b[0] - a[0])

    start = clock(0, *marks[:2])
    end = clock(len(data), *marks[-2:])
    chunks = []
    i = 1
    for pos in range(0, len(data), CHUNK):
        while i < len(marks) - 1 and pos > marks[i][0]:
            i += 1
        ticks = clock(pos, marks[i - 1], marks[i])
        chunks.append(((ticks - start) / 27_000_000, data[pos:pos + CHUNK]))
    return (end - start) / 27_000_000, chunks


def replay(send, sections):
    # Absolute deadlines keep socket writes and sleep jitter from accumulating
    # across packets, deliberate clock resets, or subsequent loops.
    origin = time.monotonic()
    while True:
        for duration, chunks in sections:
            for offset, chunk in chunks:
                delay = origin + offset - time.monotonic()
                if delay > 0:
                    time.sleep(delay)
                send(chunk)
            origin += duration


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("capture", type=Path)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=9113)
    parser.add_argument("--prefix", default="")
    parser.add_argument("--allow", default="127.0.0.0/8")
    parser.add_argument("--hours", type=float)
    args = parser.parse_args()
    allowed = ip_network(args.allow)
    prefix = args.prefix.rstrip("/")
    base = f"http://{args.host}:{args.port}{prefix}"
    data = memoryview(args.capture.read_bytes())
    feeds = {"/original.ts": [schedule(data)]}
    # Packet offsets in FFmpeg ticket 2086. Replay a previous section without
    # rewriting timestamps or moving the cut to a keyframe.
    if len(data) == 101043044:
        feeds["/splice.ts"] = [schedule(data[:29235316]), schedule(data[3760000:22901972])]
    playlist = "#EXTM3U\n#EXTINF:-1,Teletext Original\n" + base + "/original.ts\n"
    if "/splice.ts" in feeds:
        playlist += "#EXTINF:-1,Teletext Splice\n" + base + "/splice.ts\n"
    playlist = playlist.encode()

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_HEAD(self):
            self.do_GET()

        def do_GET(self):
            if ip_address(self.client_address[0]) not in allowed or not self.path.startswith(prefix + "/"):
                return self.send_error(404)
            path = self.path[len(prefix):].split("?")[0]
            if path != "/demo.m3u" and path not in feeds:
                return self.send_error(404)
            self.connection.settimeout(10)
            try:
                self.send_response(200)
                if path == "/demo.m3u":
                    self.send_header("Content-Type", "audio/x-mpegurl")
                    self.send_header("Content-Length", str(len(playlist)))
                else:
                    self.send_header("Content-Type", "video/mp2t")
                self.end_headers()
                if self.command == "GET":
                    if path == "/demo.m3u":
                        self.wfile.write(playlist)
                    else:
                        replay(self.wfile.write, feeds[path])
            except OSError:
                pass

    with ThreadingHTTPServer((args.host, args.port), Handler) as server:
        print(base + "/demo.m3u", flush=True)
        if args.hours:
            server.timeout = 2
            end = time.monotonic() + args.hours * 3600
            while time.monotonic() < end:
                server.handle_request()
        else:
            server.serve_forever()


if __name__ == "__main__":
    main()
