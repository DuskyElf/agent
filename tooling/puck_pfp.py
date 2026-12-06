"""Draw the puck profile pictures as pixel art, standard library only.

    puck_pfp [OUTDIR] [--scale N]

Writes puck-hooded.png, puck-bare.png and puck-badge.png into OUTDIR
(default ~/.pi/agent/.tmp/puck). Each is a 64x64 pixel grid scaled N times
with nearest neighbour, so 512x512 at the default N of 8.

No PIL and no image tool: the PNG is assembled by hand with struct and
zlib, filter 0 on every row and colour type 6, RGBA. Nothing is
transparent here: the panel behind each figure covers every row.

Every colour lives in PALETTE. Heads are ellipses around x=32; the hood,
hair and tunic are tables of half widths per row mirrored around the same
line; the ears are inner and outer columns per row. Redraw in another
scheme by editing the palette, reshape a figure by editing its table or
the row lists inside its draw function.
"""

import argparse
import math
import os
import struct
import sys
import zlib

W = 64
CENTER = W // 2

PALETTE = {
    "sky_top": (44, 20, 82, 255),
    "sky_high": (108, 34, 112, 255),
    "sky_mid": (182, 50, 96, 255),
    "sky_low": (236, 108, 72, 255),
    "sky_bottom": (252, 174, 80, 255),
    "sun": (255, 228, 152, 255),
    "hood": (52, 30, 70, 255),
    "hood_shadow": (28, 15, 42, 255),
    "hood_rim": (255, 150, 76, 255),
    "skin": (246, 202, 156, 255),
    "skin_shade": (202, 142, 110, 255),
    "skin_mid": (228, 176, 134, 255),
    "hair": (216, 228, 244, 255),
    "hair_shade": (142, 160, 196, 255),
    "dark": (26, 14, 34, 255),
    "teeth": (255, 250, 240, 255),
    "pin": (126, 218, 255, 255),
    "badge": (34, 24, 52, 255),
    "badge_rim": (98, 74, 122, 255),
    "gold": (244, 182, 48, 255),
    "gold_shade": (186, 124, 24, 255),
}

# Sky stops, (row, colour name), read top to bottom.
SKY = ((0, "sky_top"), (14, "sky_high"), (30, "sky_mid"), (46, "sky_low"), (63, "sky_bottom"))
# The low sun is a glow, not a disc: it lights the sky and leaves the figure a rim.
GLOW_CENTRE = (CENTER, 48)
GLOW_RADIUS = 34
GLOW_STRENGTH = 0.55


class Canvas:
    def __init__(self):
        self.px = [[None] * W for _ in range(W)]

    def set(self, x, y, colour):
        if 0 <= x < W and 0 <= y < W:
            self.px[y][x] = colour

    def row(self, y, x0, x1, colour):
        for x in range(x0, x1 + 1):
            self.set(x, y, colour)

    def span(self, y, half, colour):
        """One mirrored row of half*2 pixels around the centre."""
        self.row(y, CENTER - half, CENTER + half - 1, colour)

    def spans(self, table, colour):
        for y, half in table:
            self.span(y, half, colour)

    def ellipse(self, cx, cy, rx, ry, colour):
        for y in range(W):
            dy = (y - cy) / ry
            if abs(dy) > 1:
                continue
            half = round(rx * math.sqrt(1 - dy * dy))
            self.row(y, cx - half, cx + half - 1, colour)


def mix(a, b, t):
    return tuple(round(a[i] + (b[i] - a[i]) * t) for i in range(4))


def sky(c):
    """Banded sunset, brightest where the sun goes down behind the figure."""
    for y in range(W):
        band = None
        for index in range(len(SKY) - 1):
            y0, name0 = SKY[index]
            y1, name1 = SKY[index + 1]
            if y0 <= y <= y1:
                # Eight steps per stretch, so the sky reads in flat bands.
                t = round((y - y0) / (y1 - y0) * 8) / 8
                band = mix(PALETTE[name0], PALETTE[name1], t)
                break
        for x in range(W):
            distance = math.hypot(x - GLOW_CENTRE[0], y - GLOW_CENTRE[1]) / GLOW_RADIUS
            light = (1 - min(1.0, distance)) ** 2 * GLOW_STRENGTH
            c.set(x, y, mix(band, PALETTE["sun"], light) if light > 0.02 else band)


def mirror_row(c, y, inner, outer, colour):
    """One row on both sides, from the inner column out to the outer one."""
    c.row(y, CENTER - outer, CENTER - inner, colour)
    c.row(y, CENTER + inner - 1, CENTER + outer - 1, colour)


def disc(c, cx, cy, radius, colour):
    for y in range(W):
        for x in range(W):
            if (x - cx) ** 2 + (y - cy) ** 2 <= radius * radius:
                c.set(x, y, colour)


def snowflake(c, cx, cy, colour, arm):
    """A cross, its diagonals and a solid middle, small enough to stay crisp."""
    for step in range(-arm, arm + 1):
        c.set(cx + step, cy, colour)
        c.set(cx, cy + step, colour)
        c.set(cx + step, cy + step, colour)
        c.set(cx + step, cy - step, colour)


def rim(c, table, colour):
    """Light the outer pixel of each mirrored row, so the sun reads behind."""
    for y, half in table:
        c.set(CENTER - half, y, colour)
        c.set(CENTER + half - 1, y, colour)


HOOD = (
    (9, 1), (10, 2), (11, 4), (12, 5), (13, 6), (14, 7), (15, 8), (16, 9),
    (17, 9), (18, 10), (19, 10), (20, 11), (21, 11), (22, 12), (23, 12),
    (24, 13), (25, 13), (26, 14), (27, 14), (28, 15), (29, 15), (30, 15),
    (31, 15), (32, 16), (33, 16), (34, 16), (35, 17), (36, 17), (37, 17),
    (38, 18), (39, 18), (40, 18), (41, 19), (42, 19), (43, 19), (44, 20),
    (45, 20), (46, 21), (47, 21), (48, 22), (49, 22), (50, 23), (51, 23),
    (52, 23), (53, 24), (54, 24), (55, 24), (56, 25), (57, 25), (58, 25),
    (59, 25), (60, 25), (61, 26), (62, 26), (63, 26),
)

# (row, inner column, outer column), both counted out from the centre line.
EAR = (
    (25, 17, 19), (26, 16, 19), (27, 15, 19), (28, 14, 19), (29, 13, 18),
    (30, 12, 18), (31, 11, 17), (32, 10, 16), (33, 10, 14),
)

HAIR = (
    (12, 3), (13, 5), (14, 7), (15, 8), (16, 9), (17, 10), (18, 11),
    (19, 12), (20, 13), (21, 14), (22, 14), (23, 15), (24, 15), (25, 16),
    (26, 16), (27, 16), (28, 16), (29, 16), (30, 16), (31, 16), (32, 16),
    (33, 16), (34, 15), (35, 15), (36, 15), (37, 14), (38, 14), (39, 13),
    (40, 13), (41, 12), (42, 12), (43, 11), (44, 10), (45, 9), (46, 8),
)

TUNIC = (
    (44, 7), (45, 7), (46, 8), (47, 9), (48, 10), (49, 11), (50, 12),
    (51, 14), (52, 15), (53, 17), (54, 18), (55, 20), (56, 21), (57, 22),
    (58, 23), (59, 24), (60, 24), (61, 25), (62, 25), (63, 25),
)


def draw_ears(c):
    """Two pointed ears, painted before the hair or hood that they leave."""
    for y, inner, outer in EAR:
        mirror_row(c, y, inner, outer, PALETTE["skin"])
    for y, inner, outer in EAR[:6]:
        c.set(CENTER - outer + 1, y, PALETTE["skin_shade"])
        c.set(CENTER + outer - 2, y, PALETTE["skin_shade"])


def draw_face(c):
    c.ellipse(CENTER, 33, 11, 13, PALETTE["skin"])
    # Shade down the left cheek, following the jaw rather than the grid.
    for y in range(32, 47):
        dy = (y - 33) / 13
        half = round(11 * math.sqrt(max(0.0, 1 - dy * dy)))
        c.set(CENTER - half + 1, y, PALETTE["skin_mid"])
    # Eyes: four by three with a glint, a brow above and a cheek below.
    for left in (CENTER - 8, CENTER + 5):
        c.row(26, left, left + 2, PALETTE["dark"])
        for y in (29, 30, 31):
            c.row(y, left, left + 3, PALETTE["dark"])
        c.set(left, 29, PALETTE["teeth"])
    # Nose.
    c.row(35, CENTER - 1, CENTER, PALETTE["skin_mid"])
    # The grin: raised corners, dark lip, two rows of teeth, a shaded chin.
    c.set(CENTER - 8, 37, PALETTE["dark"])
    c.set(CENTER + 7, 37, PALETTE["dark"])
    c.row(38, CENTER - 8, CENTER + 7, PALETTE["dark"])
    c.row(39, CENTER - 6, CENTER + 5, PALETTE["teeth"])
    c.row(40, CENTER - 5, CENTER + 4, PALETTE["teeth"])
    c.row(39, CENTER - 8, CENTER - 7, PALETTE["dark"])
    c.row(39, CENTER + 6, CENTER + 7, PALETTE["dark"])
    c.row(40, CENTER - 7, CENTER - 6, PALETTE["dark"])
    c.row(40, CENTER + 5, CENTER + 6, PALETTE["dark"])
    c.row(41, CENTER - 5, CENTER + 4, PALETTE["dark"])
    c.row(42, CENTER - 3, CENTER + 2, PALETTE["skin_mid"])


def puck_hooded():
    c = Canvas()
    sky(c)
    draw_ears(c)
    c.spans(HOOD, PALETTE["hood"])
    c.ellipse(CENTER, 33, 14, 16, PALETTE["hood_shadow"])
    draw_face(c)
    rim(c, HOOD, PALETTE["hood_rim"])
    snowflake(c, CENTER, 56, PALETTE["pin"], arm=2)
    return c


def puck_bare():
    c = Canvas()
    sky(c)
    draw_ears(c)
    c.spans(HAIR, PALETTE["hair"])
    draw_face(c)
    # Fringe over the brow, ending in a widow's peak, shaded underneath.
    c.spans(((19, 12), (20, 12), (21, 11), (22, 11), (23, 10), (24, 9),
             (25, 8), (26, 5)), PALETTE["hair"])
    c.spans(((26, 6), (27, 3)), PALETTE["hair_shade"])
    for y, half in ((22, 14), (25, 16), (28, 16), (31, 16), (34, 15), (37, 14),
                    (40, 13), (43, 11), (46, 8)):
        c.set(CENTER - half, y, PALETTE["hair_shade"])
    # Neck, then the tunic.
    c.spans(((43, 5), (44, 5), (45, 5), (46, 5)), PALETTE["skin_shade"])
    c.spans(TUNIC, PALETTE["hood"])
    rim(c, TUNIC, PALETTE["hood_rim"])
    # Two locks of hair falling over the shoulders.
    for y, inner, outer in ((41, 13, 15), (42, 12, 15), (43, 12, 16), (44, 11, 16),
                            (45, 11, 17), (46, 11, 17), (47, 12, 16), (48, 13, 15),
                            (49, 14, 15), (50, 14, 14)):
        mirror_row(c, y, inner, outer, PALETTE["hair"])
        c.set(CENTER - outer, y, PALETTE["hair_shade"])
        c.set(CENTER + outer - 1, y, PALETTE["hair_shade"])
    snowflake(c, CENTER, 56, PALETTE["pin"], arm=2)
    return c


def puck_badge():
    c = Canvas()
    # Dark to darker, edge to edge, so the crop to a circle leaves no sky.
    for y in range(W):
        c.row(y, 0, W - 1, mix(PALETTE["badge"], PALETTE["sky_top"], y / (W - 1)))
    disc(c, CENTER, CENTER, 29, mix(PALETTE["badge"], PALETTE["badge_rim"], 0.12))
    disc(c, CENTER, CENTER, 28, PALETTE["badge"])
    # Pointed hat, its tip folded to one side, landing on a wide brim.
    hat = tuple((y, max(2, round((y - 10) / 2)), max(0, 2 - (y - 11) // 2)) for y in range(11, 33))
    for y, half, bend in hat:
        c.row(y, CENTER + bend - half, CENTER + bend + half - 1, PALETTE["gold"])
        c.set(CENTER + bend + half - 1, y, PALETTE["gold_shade"])
    # The brim is a flat oval, not a bar, so the cone does not read as a tree.
    brim = ((32, 17), (33, 19), (34, 19), (35, 18), (36, 15))
    c.spans(brim, PALETTE["gold"])
    c.spans(((35, 18), (36, 15)), PALETTE["gold_shade"])
    snowflake(c, CENTER, 46, PALETTE["pin"], arm=5)
    c.row(46, CENTER - 1, CENTER, PALETTE["teeth"])
    c.row(47, CENTER - 1, CENTER, PALETTE["teeth"])
    return c


VARIANTS = (("puck-hooded", puck_hooded), ("puck-bare", puck_bare), ("puck-badge", puck_badge))


def write_png(path, canvas, scale):
    size = W * scale
    rows = []
    for row in canvas.px:
        line = bytearray([0])
        for pixel in row:
            line += bytes(pixel or (0, 0, 0, 0)) * scale
        rows.append(bytes(line))
    raw = b"".join(line * scale for line in rows)

    def chunk(tag, data):
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)

    header = struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0)
    body = chunk(b"IHDR", header) + chunk(b"IDAT", zlib.compress(raw, 9)) + chunk(b"IEND", b"")
    with open(path, "wb") as handle:
        handle.write(b"\x89PNG\r\n\x1a\n" + body)


def one_line(text):
    return " ".join(str(text).split())


def scale_of(value):
    try:
        number = int(value)
    except ValueError:
        raise argparse.ArgumentTypeError("must be a whole number")
    if number < 1 or number > 64:
        raise argparse.ArgumentTypeError("must be 1 or more and 64 or less")
    return number


def main(argv=None):
    parser = argparse.ArgumentParser(prog="puck_pfp", description="Draw the puck profile pictures as pixel art.")
    parser.add_argument("outdir", nargs="?", default="~/.pi/agent/.tmp/puck", help="where the PNGs go")
    parser.add_argument("--scale", type=scale_of, default=8, help="nearest neighbour scale, 8 gives 512x512")
    args = parser.parse_args(argv)
    outdir = os.path.expanduser(args.outdir)
    try:
        os.makedirs(outdir, exist_ok=True)
        paths = []
        for name, draw in VARIANTS:
            paths.append(os.path.join(outdir, name + ".png"))
            write_png(paths[-1], draw(), args.scale)
    except OSError as exc:
        print(f"puck_pfp: cannot write into {outdir}: {one_line(exc)}"[:300], file=sys.stderr)
        return 1
    for path in paths:
        print(path)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
