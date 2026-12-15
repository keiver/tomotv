import unittest
from unittest.mock import patch

import teletext


def packet(ticks):
    base, extension = divmod(ticks, 300)
    pcr = (base << 15) | (63 << 9) | extension
    return b"\x47\x00\x30\x30\x07\x10" + pcr.to_bytes(6, "big") + bytes(176)


class TeletextTests(unittest.TestCase):
    def test_clock_paces_variable_bitrate_without_rewriting_packets(self):
        filler = (b"\x47\x00\x30\x10" + bytes(184)) * 63
        stream = packet(300) + filler + packet(270300) + filler + packet(1080300) + filler
        duration, chunks = teletext.schedule(memoryview(stream))
        self.assertEqual([offset for offset, _ in chunks], [0, 0.01, 0.04])
        self.assertAlmostEqual(duration, 0.07)
        self.assertEqual(b"".join(chunk for _, chunk in chunks), stream)

    def test_send_time_does_not_accumulate_across_the_splice_or_loop(self):
        now = 0
        arrivals = []

        def advance(seconds):
            nonlocal now
            now += seconds

        def send(chunk):
            arrivals.append((round(now, 4), chunk))
            if len(arrivals) == 5:
                raise BrokenPipeError
            advance(0.002)

        sections = [(0.04, [(0, b"a"), (0.01, b"b")]), (0.02, [(0, b"c")])]
        with patch.object(teletext.time, "monotonic", lambda: now), patch.object(teletext.time, "sleep", advance):
            with self.assertRaises(BrokenPipeError):
                teletext.replay(send, sections)
        self.assertEqual(arrivals, [(0, b"a"), (0.01, b"b"), (0.04, b"c"), (0.06, b"a"), (0.07, b"b")])

    def test_clock_reset_needs_a_separate_schedule(self):
        with self.assertRaises(ValueError):
            teletext.schedule(packet(270000) + packet(0))
