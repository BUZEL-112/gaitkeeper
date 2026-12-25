"""Run: python scoring/test_scoring.py"""
from features import features
from score import verdict


def e(kind, t, **more):
    return {"kind": kind, "page": "p", "t": t, "x": None, "y": None, "button": None, "scroll_on": None,
            "key_class": None, "key_repeat": None, "press_no": None, **more}


def mouse(points, step=16):
    return [e("move", i * step, x=x, y=y) for i, (x, y) in enumerate(points)]


# nothing happened
f = features([])
assert f[0] == 0 and f[1] == 0 and f[2:14] == [-1] * 12 and f[15] == -1 and f[34] == 0 and f[35:47] == [-1] * 12

# a right angle: directions 0 and 90, one angle of 90, bend 1/2
f = features(mouse([(0, 0), (10, 0), (10, 10)]))
assert f[:4] == [3, 1, 45, 45] and abs(f[6] - 90) < 1e-6 and abs(f[10] - 0.5) < 1e-6 and f[9] == -1

# a long pause cuts the path; two points are not a path; standing still adds nothing
assert features(mouse([(0, 0), (10, 0), (10, 10)], step=300))[1] == 0
assert features(mouse([(0, 0), (0, 0), (5, 5), (5, 5)]))[1] == 0

# two keys: held 50 and 30 ms, 100 ms apart, the second is a delete; one key never released
f = features([e("keydown", 0, press_no=1, key_class="other", key_repeat=False), e("keyup", 50, press_no=1),
              e("keydown", 150, press_no=2, key_class="delete", key_repeat=False), e("keyup", 180, press_no=2),
              e("keydown", 200, press_no=3, key_class="other", key_repeat=False)])
assert f[34] == 1 and f[35] == 60 and f[39] == 40 and f[43:47] == [1, 0, 1, 1 / 3]

# one scroll of 100 px in 40 ms
f = features([e("scroll", 0, x=0, y=0, scroll_on="window"), e("scroll", 20, x=0, y=60, scroll_on="window"),
              e("scrollend", 40, x=0, y=100, scroll_on="window")])
assert f[24:27] == [1, 1, 100] and f[30] == 40

# the model must not answer where it was never trained
busy = mouse([(i, i) for i in range(30)])
assert verdict(busy, 0.9) == "looks like an AI agent" and verdict(busy, 0.1) == "looks like a person"
assert verdict([*busy, e("touchstart", 1)], 0.9).startswith("not sure")
assert verdict(busy[:5], 0.9).startswith("not sure")
assert verdict([e("click", i) for i in range(30)], 0.9).startswith("not sure")
print("ok")
