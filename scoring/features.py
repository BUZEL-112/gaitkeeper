"""Turns one visit, as stored in agentdet.events, into the 50 numbers the FP-Agent models expect.

Written from the published feature definitions (FP-Agent, arXiv 2605.01247, table 7). -1 means "could not be measured".
Differences we cannot avoid, because we store less on purpose:
  - we do not know which scrolling box moved, only "window" or "element", so boxes on one page count as one;
  - nothing is recorded in secret fields, so typing counts are lower on pages that have them.
"""

from itertools import pairwise
from math import atan2, degrees, hypot
from statistics import mean, median, stdev

import numpy as np

NONE4 = [-1.0] * 4
BURST_MS = 300  # a pause this long ends a mouse movement
MAX_INTERKEY_MS = 2000


def stats(v):
    return [mean(v), median(v), max(v) - min(v), stdev(v) if len(v) > 1 else -1.0] if v else NONE4


def without_outliers(v):
    if len(v) < 4:
        return v
    q1, q3 = np.percentile(v, [25, 75])
    edge = 1.5 * (q3 - q1)
    return [x for x in v if q1 - edge <= x <= q3 + edge]


def mouse_paths(events):
    """Movements of at least three different points, cut at pauses and after each click."""
    paths, path, pressed, last = [], [], False, None

    def close():
        points = [p for i, p in enumerate(path) if i == 0 or p != path[i - 1]]
        if len(points) >= 3:
            paths.append(points)
        path.clear()

    for e in events:
        if e["kind"] not in ("move", "down", "up"):
            continue
        if last is not None and e["t"] - last >= BURST_MS or pressed and e["kind"] != "up":
            close()
            pressed = False
        path.append((e["x"], e["y"]))
        if e["kind"] == "down":
            pressed = True
        elif e["kind"] == "up" and pressed:
            close()
            pressed = False
        last = e["t"]
    close()
    return paths


def mouse_shape(events):
    directions, angles, bends = [], [], []
    for p in mouse_paths(events):
        directions += [degrees(atan2(b[1] - a[1], b[0] - a[0])) for a, b in pairwise(p)]
        for a, b, c in zip(p, p[1:], p[2:]):
            ux, uy, vx, vy = a[0] - b[0], a[1] - b[1], c[0] - b[0], c[1] - b[1]
            cos = (ux * vx + uy * vy) / (hypot(ux, uy) * hypot(vx, vy) + 1e-9)
            angles.append(float(np.degrees(np.arccos(np.clip(cos, -1, 1)))))
            length = hypot(c[0] - a[0], c[1] - a[1])
            bends.append(abs(ux * vy - uy * vx) / length**2 if length > 1e-9 else 0.0)
    return [1.0 if directions else 0.0, *stats(directions), *stats(angles), *stats(bends)]


def scrolling(events):
    scrolls = [e for e in events if e["kind"] == "scroll"]
    ends = [e for e in events if e["kind"] == "scrollend"]
    distances, times = [], []
    if scrolls and ends:
        boxes = {}
        for e in events:
            if e["kind"] in ("scroll", "scrollend"):
                boxes.setdefault((e["page"], e["scroll_on"]), []).append(e)
        for box in boxes.values():
            burst, before = [], None
            for e in box:
                burst.append(e)
                if e["kind"] != "scrollend":
                    continue
                at = [(b["x"], b["y"]) for b in burst]
                moved = sum(hypot(b[0] - a[0], b[1] - a[1]) for a, b in pairwise(at))
                if before is not None:
                    moved += hypot(at[0][0] - before[0], at[0][1] - before[1])
                lasted = burst[-1]["t"] - burst[0]["t"]
                if lasted:
                    times.append(lasted)
                if lasted or before is not None:
                    distances.append(moved)
                burst, before = [], at[-1]
    return [float(bool(scrolls)), float(bool(ends)), *stats(distances), *stats(times)]


def typing(events):
    downs = [e for e in events if e["kind"] == "keydown"]
    if not downs or not any(e["kind"] == "keyup" for e in events):
        return [0.0, *[-1.0] * 12]
    gaps, holds, held, released, lost_up = [], [], {}, None, False
    for e in events:
        key = (e["page"], e["press_no"])
        if e["kind"] == "keydown":
            if released is not None:
                gaps.append(e["t"] - released)
                released = None
            if not e["key_repeat"]:
                held.setdefault(key, e["t"])
        elif e["kind"] == "keyup":
            if key in held:
                holds.append(e["t"] - held.pop(key))
            else:
                lost_up = True
            released = e["t"]
    gaps = [g for g in without_outliers(gaps) if g <= MAX_INTERKEY_MS]
    deletes = sum(e["key_class"] == "delete" for e in downs)
    return [1.0, *stats(gaps), *stats(without_outliers(holds)), float(bool(held)), float(lost_up), float(deletes), deletes / len(downs)]


def features(events):
    """events: dicts with kind, page, t (ms on the session clock), x, y, button, scroll_on, key_class, key_repeat, press_no."""
    events = sorted(events, key=lambda e: e["t"])
    count = lambda kind: sum(e["kind"] == kind for e in events)
    out = [float(count("move")), *mouse_shape(events)]
    for button in range(5):
        down, up = (sum(e["kind"] == k and e["button"] == button for e in events) for k in ("down", "up"))
        out += [float(down + up > 0), down / up if up else (0.0 if down else -1.0)]
    out += [*scrolling(events), *typing(events), float(count("paste") > 0), float(count("input")), float(count("change"))]
    assert len(out) == 50
    return out
