"""Closette try-on worker: dresses a person photo in ONE garment per request.

Run on the GPU machine:
    uvicorn app:app --host 0.0.0.0 --port 8095

Nest (src/tryon) calls POST /v1/tryon/step once per garment and chains the
results, so this service stays stateless.
"""

from __future__ import annotations

import hmac
import os
import time

from fastapi import FastAPI, File, Form, Header, HTTPException, UploadFile
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import JSONResponse, Response

from engines import RunOptions, build_engine
from imaging import (
    ImageInputError,
    prepare_garment,
    prepare_person,
    to_png_bytes,
    validate_cloth_type,
)

MAX_UPLOAD_BYTES = 12 * 1024 * 1024

app = FastAPI(title="Closette try-on worker")
engine = build_engine()
api_key = os.environ.get("TRYON_API_KEY", "").strip()


def check_key(provided: str | None) -> None:
    if not api_key:
        return
    if not provided or not hmac.compare_digest(provided, api_key):
        raise HTTPException(status_code=401, detail="Missing or wrong X-Tryon-Key.")


@app.on_event("startup")
def warm_up() -> None:
    # Load CatVTON at boot so the first user request is not the slow one.
    if os.environ.get("TRYON_WARM_UP", "1") == "1" and hasattr(engine, "warm_up"):
        engine.warm_up()


@app.get("/health")
def health() -> dict:
    return {"ok": True, **engine.describe()}


async def read_limited(upload: UploadFile, field: str) -> bytes:
    data = await upload.read(MAX_UPLOAD_BYTES + 1)
    if len(data) > MAX_UPLOAD_BYTES:
        raise HTTPException(status_code=413, detail=f"{field} is larger than 12 MB.")
    return data


@app.post("/v1/tryon/step")
async def tryon_step(
    person: UploadFile = File(...),
    garment: UploadFile = File(...),
    cloth_type: str = Form(...),
    steps: int = Form(50),
    guidance: float = Form(2.5),
    seed: int = Form(42),
    x_tryon_key: str | None = Header(default=None),
) -> Response:
    check_key(x_tryon_key)
    if not 10 <= steps <= 100:
        raise HTTPException(status_code=422, detail="steps must be between 10 and 100.")
    if not 1.0 <= guidance <= 10.0:
        raise HTTPException(status_code=422, detail="guidance must be between 1 and 10.")

    person_bytes = await read_limited(person, "person")
    garment_bytes = await read_limited(garment, "garment")
    try:
        kind = validate_cloth_type(cloth_type)
        person_image = prepare_person(person_bytes)
        garment_image = prepare_garment(garment_bytes)
    except ImageInputError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc

    started = time.perf_counter()
    result = await run_in_threadpool(
        engine.run,
        person_image,
        garment_image,
        kind,
        RunOptions(steps=steps, guidance=guidance, seed=seed),
    )
    elapsed_ms = int((time.perf_counter() - started) * 1000)
    return Response(
        content=to_png_bytes(result),
        media_type="image/png",
        headers={
            "X-Tryon-Engine": engine.name,
            "X-Tryon-Model-Version": engine.version,
            "X-Tryon-Elapsed-Ms": str(elapsed_ms),
        },
    )


@app.exception_handler(RuntimeError)
async def runtime_error(_request, exc: RuntimeError) -> JSONResponse:
    return JSONResponse(status_code=503, content={"detail": str(exc)})
