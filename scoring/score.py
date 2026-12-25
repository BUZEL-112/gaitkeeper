"""Offline scoring of finished visits. For research reports only: never use it to block or challenge anyone.

Usage: python score.py MODEL_DIR < visits.json > scores.json
MODEL_DIR holds the Track A files (inference_track_a.py and its .joblib). Loading a .joblib runs code: use only your own copy.
visits.json: {"name of visit": [events, as described in features.py], ...}
"""

import json
import sys
import warnings

from features import features

MIN_EVENTS = 20


def verdict(events, ai_probability):
    """The model was trained on finished desktop visits only, and mostly asks "did a mouse travel along a path?".
    Where that question makes no sense it must not answer."""
    kinds = [e["kind"] for e in events]
    if any(k.startswith("touch") for k in kinds):
        return "not sure: touch screen"
    if sum(k not in ("view", "visible", "hidden") for k in kinds) < MIN_EVENTS:
        return "not sure: too little activity"
    if not any(k in ("move", "down") for k in kinds):
        return "not sure: no mouse used"
    return "looks like an AI agent" if ai_probability >= 0.5 else "looks like a person"


def main():
    sys.path.insert(0, sys.argv[1])
    from inference_track_a import load_track_a_bundle, predict_ai_probability

    warnings.filterwarnings("ignore", message="X does not have valid feature names")
    bundle = load_track_a_bundle(f"{sys.argv[1]}/best_behavioral_lgbm_bundle.joblib")
    out = {}
    for name, events in json.load(sys.stdin).items():
        numbers = features(events)
        p = float(predict_ai_probability(numbers, bundle)[0])
        out[name] = {"verdict": verdict(events, p), "model_says_ai": round(p, 4), "mouse_moves": int(numbers[0]), "mouse_path": bool(numbers[1])}
    json.dump(out, sys.stdout, indent=1)
    print()


if __name__ == "__main__":
    main()
