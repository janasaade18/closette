"""Local inference API. The mobile app calls this and does not load the model."""

from __future__ import annotations

import asyncio
import base64
import io
import json
import logging
import os
import sys
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI, File, Form, HTTPException, Query, Request, UploadFile
from fastapi.concurrency import run_in_threadpool
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

from inference.analyze import BadLighting, warm_up
from inference.contract import error_body
from inference.device import chosen
from inference.photos import PhotoExpired, Photos
from inference.pipeline import GarmentPipeline, ModelError, build_default_pipeline
from inference.validate import MAX_IMAGE_BYTES, InvalidImage, load_image
from quality.lighting import score_lighting
from quality.matting import shared_matter
from quality.person_photo import check_person_photo
from quality.product_check import SegmenterMissing, check_product
from quality.refine import BadEdits, CutoutEditor, NothingLeft, read_strokes
from quality.save_prep import encode_cutout, prepare_save
from taxonomy import MODEL_VERSION, load_taxonomy

logger = logging.getLogger("closette.garment")

HTTP_STATUS = {
    "too_large": 413,
    "unsupported_format": 415,
    "corrupt": 400,
    "empty": 400,
    "too_small": 400,
}


def create_app(pipeline: GarmentPipeline | None = None, person_detector=None) -> FastAPI:
    @asynccontextmanager
    async def lifespan(app: FastAPI):
        # Load the models before the first photo arrives (about 20 s on a laptop
        # CPU) instead of during it. CLOSETTE_WARMUP=0 skips this.
        if app.state.pipeline is None and os.environ.get("CLOSETTE_WARMUP", "1").strip() != "0":
            try:
                warm_up(_pipeline(app))
                logger.info("garment models loaded")
            except Exception:  # noqa: BLE001 - the server should still start
                logger.exception("warm-up failed; models will load on the first photo")
        yield

    app = FastAPI(title="Closette garment classifier", version=MODEL_VERSION, lifespan=lifespan)
    app.add_middleware(
        CORSMiddleware,
        allow_origins=["*"],
        allow_methods=["*"],
        allow_headers=["*"],
    )
    app.state.pipeline = pipeline
    app.state.person_detector = person_detector
    photos = Photos(lambda: _pipeline(app))
    editor = CutoutEditor()

    @app.exception_handler(HTTPException)
    async def http_error(_request: Request, exc: HTTPException) -> JSONResponse:
        body = exc.detail if isinstance(exc.detail, dict) else error_body("error", str(exc.detail))
        return JSONResponse(status_code=exc.status_code, content=body)

    @app.get("/health")
    def health() -> dict:
        return {"ok": True, "model_version": MODEL_VERSION, "devices": chosen(), **shared_matter().status()}

    @app.get("/v1/garments/taxonomy")
    def taxonomy() -> dict:
        data = load_taxonomy()
        return {
            "version": data["version"],
            "task": data["task"],
            "groups": data["groups"],
            "labels": data["labels"],
            "policy": data["policy"],
        }

    @app.post("/v1/garments/classify")
    async def classify(
        image: UploadFile = File(...),
        include_embedding: bool = Query(False),
        include_mask: bool = Query(True),
    ) -> dict:
        payload = await image.read(MAX_IMAGE_BYTES + 1)
        try:
            photo = load_image(payload)
        except InvalidImage as exc:
            raise HTTPException(
                status_code=HTTP_STATUS.get(exc.code, 400),
                detail=error_body(exc.code, exc.message),
            ) from exc
        lighting = score_lighting(photo)
        if not lighting["ok"]:
            detail = error_body("bad_lighting", lighting["guidance"])
            detail["lighting"] = lighting
            raise HTTPException(status_code=422, detail=detail)
        try:
            result = await run_in_threadpool(
                _pipeline(app).predict_image,
                photo,
                include_embedding=include_embedding,
                include_mask=include_mask,
            )
        except ImportError as exc:
            raise HTTPException(
                status_code=503,
                detail=error_body("model_unavailable", str(exc)),
            ) from exc
        except ModelError as exc:
            logger.exception("classify failed")
            raise HTTPException(
                status_code=500,
                detail=error_body("model_error", str(exc)),
            ) from exc
        logger.info(
            "classify status=%s subcategory=%s latency_ms=%s",
            result["status"],
            result["subcategory"],
            result["latency_ms"],
        )
        return result

    @app.post("/v1/garments/analyze")
    async def analyze(
        image: UploadFile = File(...),
        k: int = Form(6),
    ) -> dict:
        """Lighting, type, color, pattern and texture in one request.

        `photo_id` in the answer can be sent to save-prep instead of the photo.
        """
        payload = await image.read(MAX_IMAGE_BYTES + 1)
        try:
            photo = await run_in_threadpool(photos.add, payload)
        except InvalidImage as exc:
            raise HTTPException(
                status_code=HTTP_STATUS.get(exc.code, 400),
                detail=error_body(exc.code, exc.message),
            ) from exc
        try:
            # The work goes on if the phone hangs up, so its next try finds it.
            result = await asyncio.shield(asyncio.wrap_future(photos.analyze(photo, k)))
        except BadLighting as exc:
            detail = error_body("bad_lighting", str(exc))
            detail["lighting"] = exc.lighting
            raise HTTPException(status_code=422, detail=detail) from exc
        except ImportError as exc:
            raise HTTPException(
                status_code=503,
                detail=error_body("model_unavailable", str(exc)),
            ) from exc
        except ModelError as exc:
            logger.exception("analyze failed")
            raise HTTPException(
                status_code=500,
                detail=error_body("model_error", str(exc)),
            ) from exc
        logger.info(
            "analyze status=%s subcategory=%s appearance=%s timing_ms=%s",
            result["status"],
            result["subcategory"],
            result["appearance"].get("status"),
            result["timing_ms"],
        )
        return result

    @app.post("/v1/garments/save-prep")
    async def save_prep(
        image: UploadFile | None = File(None),
        photo_id: str | None = Form(None),
        known: str | None = Form(None),
        k: int = Form(6),
    ) -> dict:
        """Lighting, garment and closet cutout for /garments/save, from the warm models.

        Send `photo_id` from /analyze, or the photo. `known` is the type, color,
        pattern, texture and box the user confirmed (JSON). With it, only
        SegFormer and the cutout run, and usually those are done already.
        """
        try:
            if image is not None:
                payload = await image.read(MAX_IMAGE_BYTES + 1)
                photo = await run_in_threadpool(photos.add, payload)
            else:
                photo = photos.get(photo_id or "")
        except PhotoExpired as exc:
            raise HTTPException(
                status_code=404,
                detail=error_body("photo_expired", "Send the photo again."),
            ) from exc
        except InvalidImage as exc:
            raise HTTPException(
                status_code=HTTP_STATUS.get(exc.code, 400),
                detail=error_body(exc.code, exc.message),
            ) from exc
        parsed_known = None
        if known:
            try:
                parsed_known = json.loads(known)
            except json.JSONDecodeError as exc:
                raise HTTPException(
                    status_code=400,
                    detail=error_body("invalid_known", "known must be JSON"),
                ) from exc
            if not isinstance(parsed_known, dict):
                raise HTTPException(
                    status_code=400,
                    detail=error_body("invalid_known", "known must be a JSON object"),
                )
        try:
            if parsed_known and parsed_known.get("subcategory"):
                result = await run_in_threadpool(photos.save_prep, photo, parsed_known)
            else:
                result = await run_in_threadpool(_prepare_unknown, _pipeline(app), photo.image, k)
        except ImportError as exc:
            raise HTTPException(
                status_code=503,
                detail=error_body("model_unavailable", str(exc)),
            ) from exc
        except ModelError as exc:
            logger.exception("save-prep failed")
            raise HTTPException(
                status_code=500,
                detail=error_body("model_error", str(exc)),
            ) from exc
        logger.info(
            "save-prep status=%s known=%s cutout=%s",
            result["status"],
            parsed_known is not None,
            result.get("cutout_method"),
        )
        return result

    @app.post("/v1/garments/cutout-edit")
    async def cutout_edit(
        source: UploadFile = File(...),
        strokes: str = Form("[]"),
        has_photo: bool = Form(True),
        want: str = Form("preview"),
    ) -> dict:
        """Draw the user's strokes on a saved cutout. No model runs.

        `source` is the photo with the automatic cutout as its transparency
        (`source_base64` from save-prep), or the cutout alone with has_photo=false.
        want=open: the photo and the cutout, to start. preview: the cutout.
        cropped: the cutout the way the closet shows it.
        final: the finished closet file and how much was changed.
        """
        data = await source.read(MAX_IMAGE_BYTES + 1)
        try:
            return await run_in_threadpool(_cutout_edit, editor, data, strokes, has_photo, want)
        except BadEdits as exc:
            raise HTTPException(status_code=400, detail=error_body("bad_edits", str(exc))) from exc
        except NothingLeft as exc:
            raise HTTPException(
                status_code=422,
                detail=error_body("nothing_left", "Everything is erased. Bring some of the piece back first."),
            ) from exc

    @app.post("/v1/garments/product-check")
    async def product_check(
        image: UploadFile = File(...),
        category: str | None = Form(None),
    ) -> dict:
        """Approve or reject a brand's product photo, and describe the product."""
        payload = await image.read(MAX_IMAGE_BYTES + 1)
        try:
            photo = load_image(payload)
        except InvalidImage as exc:
            raise HTTPException(
                status_code=HTTP_STATUS.get(exc.code, 400),
                detail=error_body(exc.code, exc.message),
            ) from exc
        try:
            result = await run_in_threadpool(check_product, _pipeline(app), photo, category=category)
        except (ImportError, SegmenterMissing) as exc:
            raise HTTPException(
                status_code=503,
                detail=error_body("model_unavailable", str(exc)),
            ) from exc
        except ModelError as exc:
            logger.exception("product-check failed")
            raise HTTPException(
                status_code=500,
                detail=error_body("model_error", str(exc)),
            ) from exc
        logger.info(
            "product-check status=%s reasons=%s %s",
            result["status"],
            [reason["code"] for reason in result["reasons"]],
            result["measures"],
        )
        return result

    @app.post("/v1/garments/appearance")
    async def appearance(
        image: UploadFile = File(...),
        classification: str | None = Form(None),
        k: int | None = Form(None),
    ) -> dict:
        payload = await image.read(MAX_IMAGE_BYTES + 1)
        try:
            photo = load_image(payload)
        except InvalidImage as exc:
            raise HTTPException(
                status_code=HTTP_STATUS.get(exc.code, 400),
                detail=error_body(exc.code, exc.message),
            ) from exc

        parsed_classification = None
        if classification:
            try:
                parsed_classification = json.loads(classification)
            except json.JSONDecodeError as exc:
                raise HTTPException(
                    status_code=400,
                    detail=error_body("invalid_classification", "classification must be JSON"),
                ) from exc

        color_pattern_dir = str(Path(__file__).resolve().parents[1] / "color_pattern")
        if color_pattern_dir not in sys.path:
            sys.path.insert(0, color_pattern_dir)

        import pipeline as cp_pipeline

        if parsed_classification is None:
            cp_pipeline._TYPE_PIPELINE = _pipeline(app)

        return await run_in_threadpool(
            cp_pipeline.classify_photo,
            photo,
            parsed_classification,
            k=k if k is not None else 6,
        )

    @app.post("/v1/person/check")
    async def person_check(
        image: UploadFile = File(...),
    ) -> dict:
        """Check a full-body person photo for See it on me."""
        payload = await image.read(MAX_IMAGE_BYTES + 1)
        try:
            photo = load_image(payload)
        except InvalidImage as exc:
            raise HTTPException(
                status_code=HTTP_STATUS.get(exc.code, 400),
                detail=error_body(exc.code, exc.message),
            ) from exc
        segmenter = None
        try:
            segmenter = getattr(_pipeline(app), "segmenter", None)
        except ImportError:
            segmenter = None
        try:
            result = await run_in_threadpool(
                check_person_photo,
                photo,
                detector=app.state.person_detector,
                segmenter=segmenter,
            )
        except ImportError as exc:
            raise HTTPException(
                status_code=503,
                detail=error_body("model_unavailable", str(exc)),
            ) from exc
        except Exception as exc:  # noqa: BLE001
            logger.exception("person-check failed")
            raise HTTPException(
                status_code=500,
                detail=error_body("model_error", str(exc)),
            ) from exc
        logger.info(
            "person-check ok=%s blocking=%s issue=%s",
            result["ok"],
            result["blocking"],
            result["issue"],
        )
        return result

    @app.post("/v1/garments/corrections")
    def corrections(body: dict) -> dict:
        from feedback import CorrectionError, store_correction

        try:
            return store_correction(body)
        except CorrectionError as exc:
            raise HTTPException(
                status_code=400,
                detail=error_body("invalid_correction", str(exc)),
            ) from exc

    return app


def _prepare_unknown(pipeline: GarmentPipeline, image, k: int) -> dict:
    prepared = prepare_save(pipeline, image, k=k)
    result = prepared.payload
    if prepared.cutout is not None:
        data, mime = encode_cutout(prepared.cutout)
        result["cutout_base64"] = base64.b64encode(data).decode("ascii")
        result["cutout_mime"] = mime
    if prepared.source is not None:
        result["source_base64"] = base64.b64encode(prepared.source).decode("ascii")
    return result


def _cutout_edit(editor: CutoutEditor, source: bytes, strokes: str, has_photo: bool, want: str) -> dict:
    drawn = read_strokes(strokes)
    if want == "final":
        cutout, changed = editor.final(source, drawn, has_photo=has_photo)
        data, mime = encode_cutout(cutout)
        return {"cutout_base64": base64.b64encode(data).decode("ascii"), "cutout_mime": mime, "changed": changed}
    if want == "cropped":
        return {"cutout": _data_uri(editor.cropped(source, drawn, has_photo=has_photo))}
    preview = editor.preview(source, drawn, has_photo=has_photo)
    result = {"cutout": _data_uri(preview), "width": preview.width, "height": preview.height}
    if want == "open":
        photo = editor.photo(source, has_photo=has_photo)
        result["photo"] = None if photo is None else _data_uri(photo)
    return result


def _data_uri(image) -> str:
    buffer = io.BytesIO()
    # method=2: a third of a second faster, and only the phone next to us gets it.
    image.save(buffer, "WEBP", quality=85, method=2)
    return "data:image/webp;base64," + base64.b64encode(buffer.getvalue()).decode("ascii")


def _pipeline(app: FastAPI) -> GarmentPipeline:
    if app.state.pipeline is None:
        try:
            app.state.pipeline = build_default_pipeline()
        except (ImportError, FileNotFoundError) as exc:
            raise ImportError(str(exc)) from exc
    return app.state.pipeline


def _show_log() -> None:
    """Uvicorn hides our lines by default, and they say where the time went."""
    if not logger.handlers:
        handler = logging.StreamHandler()
        handler.setFormatter(logging.Formatter("garment:  %(message)s"))
        logger.addHandler(handler)
        logger.setLevel(logging.INFO)
        logger.propagate = False


_show_log()
app = create_app()
