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

## Run CatVTON on a GPU machine

Rent a machine with an NVIDIA GPU (24 GB of VRAM is comfortable; CatVTON's
authors report it runs in under 8 GB at 1024 x 768). Then:

```bash
cd tryon
python -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt

# CatVTON's own code provides the pipeline and the body masker.
git clone https://github.com/Zheng-Chong/CatVTON
pip install -r CatVTON/requirements.txt   # torch, diffusers, detectron2 deps...

export TRYON_ENGINE=catvton
export CATVTON_REPO=$PWD/CatVTON
export TRYON_API_KEY=<long random string, same as TRYON_WORKER_KEY in Nest>
uvicorn app:app --host 0.0.0.0 --port 8095
```

The first start downloads the weights from Hugging Face
(`booksforcharlie/stable-diffusion-inpainting` and `zhengchong/CatVTON`) and
loads them onto the GPU. `GET /health` shows `"loaded": true` once ready.

Before the demo, start the machine early and open `/health` once.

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
| `CATVTON_REPO` | `./CatVTON` | Path to the cloned CatVTON repository |
| `CATVTON_BASE_MODEL` | `booksforcharlie/stable-diffusion-inpainting` | Base inpainting model |
| `CATVTON_ATTN_MODEL` | `zhengchong/CatVTON` | CatVTON weights (also holds DensePose and SCHP) |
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
