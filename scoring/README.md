# Offline scoring (research only)

Turns a finished visit into the 50 numbers of the FP-Agent models and asks our Track A model about it. It is not deployed, is not connected to the API, and must not be used to block or challenge anyone. The model file is private and is not in this repository.

```sh
pip install -r scoring/requirements.txt
python scoring/test_scoring.py
python scoring/score.py MODEL_DIR < visits.json
```

## What we checked

- **The converter is right.** On 240 real research visits (60 each: people, Browser Use, Manus, Claude), 99.3% to 100% of the numbers match the published ones and no verdict changed. The model may have been trained on those visits, so this checks the converter, not the model's accuracy.
- **The model mostly asks one question: did a mouse travel along a path?** Two "could the mouse path be measured" flags carry 83% of its decision weight.
  - People with the mouse numbers removed, as on a phone: 94% are called AI.
  - Agents given a person's mouse numbers: only 2% are still caught.
- **Four scripted visits to our own shop** (no real people, no real AI agents):

| Visit | Model says AI | Our verdict |
|---|---|---|
| jumps straight to each button | 1.00 | looks like an AI agent |
| clicks by code, no mouse | 0.999 | not sure: no mouse used |
| draws a curved mouse path | 0.00 | looks like a person (**wrong**) |
| phone | 0.999 | not sure: touch screen |

So `score.py` answers "not sure" for touch screens, visits without a mouse and visits with little activity. A disguised agent still gets through. Fixing that needs our own labelled visits and a model that does not lean on one signal.
