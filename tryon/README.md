# Try-on worker (See it on me)

Dresses a full-body photo in **one garment per request** using
[CatVTON](https://github.com/Zheng-Chong/CatVTON). Nest (`src/tryon`) chains
requests to dress a person in a whole outfit:

1. bottom (`lower`)
2. top (`upper`), or a dress instead of both (`overall`)
3. outer layer (`outer`)

Each step's output photo is the next step's input. Nest caches every step, so
changing only the jacket costs one GPU run instead of three.

## Run it on Modal (cloud GPU)

[Modal](https://modal.com) rents a GPU by the second. It switches on for a look
and off 5 minutes after the last one, so nobody's laptop has to stay on. The
free plan includes $30 of credit a month.

**Before deploying**, the account owner adds a card under **Settings > Usage &
Billing** and sets the **workspace budget to $30**. The budget counts usage
before the credit, so $30 means Modal stops instead of charging the card.

From this folder, on Windows (Command Prompt), with Python 3.10 or newer:

```bat
python -m venv .venv-modal
.venv-modal\Scripts\activate
set PYTHONUTF8=1
pip install -r requirements-modal.txt
modal setup
```

On macOS or Linux, use `source .venv-modal/bin/activate` and skip the `set` line.

1. Make a key and save it on Modal. Replace `YOUR_KEY` with what the first
   command prints:

   ```bat
   python -c "import secrets; print(secrets.token_urlsafe(32))"
   modal secret create closette-tryon TRYON_API_KEY=YOUR_KEY
   ```

2. Try one garment. The first run also installs everything on Modal and
   downloads the model there, so it takes a while. Open `result.png` after:

   ```bat
   modal run modal_app.py --person me.jpg --garment top.png --kind upper
   ```

3. Put it online, and copy the address it prints for `web`:

   ```bat
   modal deploy modal_app.py
   ```

4. In the Nest `.env`, then restart Nest:

   ```
   TRYON_WORKER_URL=https://<workspace>--closette-tryon-web.modal.run
   TRYON_WORKER_KEY=YOUR_KEY
   TRYON_WORKER_TIMEOUT_MS=420000
   ```

Good to know:

- `/health` shows `"asleep": true` when the GPU is off. That is normal: the next
  look wakes it, which adds a few minutes to that look only.
- Run `modal deploy modal_app.py` again after changing anything in this folder.
- Warnings about Python 3.10 are expected. Keep the Modal version in
  `requirements-modal.txt`.
- `modal app logs closette-tryon` shows errors, `modal app stop closette-tryon`
  turns it off.
- **The user's photo leaves our server** and is processed on Modal.

## Free realistic try-ons (Hugging Face)

No GPU and no payment card. Each garment is sent to a public copy of CatVTON on
[Hugging Face](https://huggingface.co/docs/hub/spaces-zerogpu), which runs it on
a shared GPU and sends the photo back.

1. Make a free account at huggingface.co and confirm the email.
2. Create a token at huggingface.co/settings/tokens with the **Read** type. Keep
   it out of Git and chats.
3. From this folder, on Windows (Command Prompt):

   ```bat
   python -m venv .venv
   .venv\Scripts\activate
   pip install -r requirements.txt
   set TRYON_ENGINE=space
   set HF_TOKEN=<your token>
   ```

   On macOS or Linux, use `source .venv/bin/activate` and `export` instead of
   `set`.

4. Try one garment first. It saves `result.png`:

   ```bash
   python try_one.py me.jpg top.png upper
   ```

5. Start the worker in the same window:

   ```bash
   uvicorn app:app --host 0.0.0.0 --port 8095
   ```

Limits to plan around:

- A free account gets 5 minutes of GPU time a day, reset 24 hours after the
  first use. An outfit uses one run per garment. Finished looks are cached by
  Nest, so opening or repeating one costs nothing. **Make the demo looks the day
  before.**
- The Space belongs to someone else and can be slow or go offline. If it does,
  set `TRYON_SPACE=franciszzj/Leffa` to use a different model.
- **The user's photo leaves our server** and goes to that Space. The app has to
  say so. Use team members' photos for testing.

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

## Run CatVTON on our own GPU machine

For example a university lab machine: Linux, Python 3.10 and an NVIDIA GPU with at least 8 GB of memory:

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
| `TRYON_ENGINE` | `catvton` | `space` (free), `catvton` (own GPU) or `mock` |
| `HF_TOKEN` | empty | Hugging Face Read token, for `space` |
| `TRYON_SPACE` | `multimodalart/CatVTON-zerogpu` | Which Space to use; `franciszzj/Leffa` also works |
| `CATVTON_REPO` | `./CatVTON` | Folder with CatVTON's code |
| `CATVTON_BASE_MODEL` | `booksforcharlie/stable-diffusion-inpainting` | Base inpainting model: a folder or a Hugging Face name |
| `CATVTON_ATTN_MODEL` | `zhengchong/CatVTON` | CatVTON weights with DensePose and SCHP: a folder or a Hugging Face name |
| `CATVTON_PRECISION` | `bf16` | `no`, `fp16` or `bf16` |
| `TRYON_SAFETY_ATTEMPTS` | `3` | Seeds tried when CatVTON's safety filter flags a result. Each attempt costs one full generation |
| `CATVTON_MASK_DEVICE` | `cuda` | `cuda` or `cpu` (set to `cpu` to move AutoMasker off the GPU if VRAM runs out) |
| `TRYON_MODEL_VERSION` | `catvton-mix-1`, or the Space's name | Change it to invalidate Nest's cache |
| `TRYON_API_KEY` | empty | Shared secret with Nest |
| `TRYON_WARM_UP` | `1` | Load the model at startup |
| `TRYON_GPU` | `L4` | Which GPU `modal deploy` asks for |

## Tests

```bash
python -m pytest -q tests
```

## License

CatVTON's weights are released for non-commercial use (CC BY-NC-SA 4.0). That
is fine for this university project; a commercial launch would need a licensed
model or API.
