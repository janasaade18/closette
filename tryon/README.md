# Try-on worker (See it on me)

Dresses a full-body photo in **one garment per request** using
[CatVTON](https://github.com/Zheng-Chong/CatVTON). Nest (`src/tryon`) chains
requests to dress a person in a whole outfit:

1. bottom (`lower`)
2. top (`upper`), or a dress instead of both (`overall`)
3. outer layer (`outer`)

Each step's output photo is the next step's input. Nest caches every step, so
changing only the jacket costs one GPU run instead of three.

## Run without a GPU (mock engine)

The mock engine pastes the garment over the right body region. It looks like a
sticker, but it lets the app and the Nest pipeline be built and demoed on any
laptop.

```bash
cd tryon
python -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt
TRYON_ENGINE=mock uvicorn app:app --host 0.0.0.0 --port 8095
```

In the Nest `.env`: `TRYON_WORKER_URL=http://127.0.0.1:8095`.

## Run CatVTON on Modal (recommended)

[Modal](https://modal.com) runs the model on a cloud GPU only while someone is
trying clothes on, and gives the worker a fixed web address. Its Starter plan
includes $30 of credit a month.

Before you start:

- **Modal needs a payment card on file before it will run a GPU**, even while
  you are inside the free credit.
- Set a low spend limit under Usage & Billing first, so going past the credit
  stops the worker instead of charging the card.

Setup, once, from this folder:

```bash
pip install modal -r requirements.txt
modal setup                # opens the browser to log in

# Make up a long random key. The backend uses the same one.
modal secret create closette-tryon TRYON_API_KEY=<long random key>
```

On Windows, run `set PYTHONUTF8=1` first if a command stops with a `charmap`
error.

Try one garment before connecting the app. The first run builds the image and
downloads the model, so it takes a while; later runs reuse it.

```bash
modal run modal_app.py --person me.jpg --garment top.png --kind upper
```

It saves `result.png`. `--kind` is `upper`, `lower`, `overall` or `outer`.

Then put it online:

```bash
modal deploy modal_app.py
```

Copy the `https://...modal.run` address it prints into the Nest `.env` and
restart the API:

```
TRYON_WORKER_URL=https://<your-workspace>--closette-tryon-web.modal.run
TRYON_WORKER_KEY=<the same long random key>
TRYON_WORKER_TIMEOUT_MS=420000
```

Good to know:

- The GPU sleeps after 5 minutes without a try-on. The next one waits while it
  starts and loads the model. **Before a demo, make one look** to wake it.
- `/health` never starts the GPU, so leaving the admin portal open doesn't use
  GPU credit. `"loaded": false` there means the GPU is asleep, not broken.
- `TRYON_GPU=A10 modal deploy modal_app.py` uses a faster, more expensive card.
  On Windows, run `set TRYON_GPU=A10` first.
- After changing the model, also set a new `TRYON_MODEL_VERSION` when deploying,
  so old cached looks aren't reused.
- `modal app logs closette-tryon` shows errors. `modal app stop closette-tryon`
  takes it offline.

## Run CatVTON on another GPU machine

Linux, Python 3.10 and an NVIDIA GPU with at least 8 GB of memory:

```bash
cd tryon
python3.10 -m venv .venv && source .venv/bin/activate
pip install -r requirements-gpu.txt
pip install fastapi==0.116.1 uvicorn==0.35.0 python-multipart==0.0.20
pip install --no-build-isolation --no-deps \
  git+https://github.com/facebookresearch/detectron2.git@8b61e102e7708427e039ecd9691bf159f4d34e5d
python download_models.py $PWD/models

export TRYON_ENGINE=catvton
export CATVTON_REPO=$PWD/models/CatVTON
export CATVTON_BASE_MODEL=$PWD/models/base
export CATVTON_ATTN_MODEL=$PWD/models/catvton
export HF_HOME=$PWD/models/hf HF_HUB_OFFLINE=1
export TRYON_API_KEY=<long random string, same as TRYON_WORKER_KEY in Nest>
uvicorn app:app --host 0.0.0.0 --port 8095
```

`GET /health` shows `"loaded": true` once the model is ready.

## API

`POST /v1/tryon/step` (multipart form)

| Field | Required | Notes |
| --- | --- | --- |
| `person` | yes | Full-body photo, or the previous step's result |
| `garment` | yes | Product photo or closet cutout (transparent PNGs are flattened on white) |
| `cloth_type` | yes | `upper`, `lower`, `overall` or `outer` |
| `steps` | no | Diffusion steps, 10 to 100, default 50 |
| `guidance` | no | 1 to 10, default 2.5 |
| `seed` | no | Default 42, so the same inputs give the same image |

Header `X-Tryon-Key` is required when `TRYON_API_KEY` is set.

Returns `image/png` (768 x 1024) with headers `X-Tryon-Engine`,
`X-Tryon-Model-Version` and `X-Tryon-Elapsed-Ms`.

## Environment

| Variable | Default | Purpose |
| --- | --- | --- |
| `TRYON_ENGINE` | `catvton` | `catvton` or `mock` |
| `CATVTON_REPO` | `./CatVTON` | Folder with CatVTON's code |
| `CATVTON_BASE_MODEL` | `booksforcharlie/stable-diffusion-inpainting` | Base inpainting model: a folder or a Hugging Face name |
| `CATVTON_ATTN_MODEL` | `zhengchong/CatVTON` | CatVTON weights with DensePose and SCHP: a folder or a Hugging Face name |
| `CATVTON_PRECISION` | `bf16` | `no`, `fp16` or `bf16` |
| `TRYON_MODEL_VERSION` | `catvton-mix-1` | Change it to invalidate Nest's cache |
| `TRYON_API_KEY` | empty | Shared secret with Nest |
| `TRYON_WARM_UP` | `1` | Load the model at startup |

## Tests

```bash
python -m pytest -q tests
```

## License

CatVTON's weights are released for non-commercial use (CC BY-NC-SA 4.0). That
is fine for this university project; a commercial launch would need a licensed
model or API.
