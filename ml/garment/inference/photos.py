"""Work done once per photo.

The upload screen needs two things from a photo: what it is, and later its
cutout. Both are kept here for a while, under an id made from the photo itself:

- The cutout starts as soon as the piece is known, while the user is still
  reading the result, so it is usually ready when they tap Save.
- Save sends the id instead of the photo, so nothing is uploaded twice.
- A photo that arrives twice (the phone gave up waiting and sent it again)
  waits for the first answer instead of starting over.
"""

from __future__ import annotations

import base64
import hashlib
import logging
import threading
import time
from collections import OrderedDict
from collections.abc import Callable
from concurrent.futures import Future, ThreadPoolExecutor

from inference.analyze import BadLighting, analyze_photo
from inference.validate import PHOTO_MAX_SIDE, load_image
from quality.save_prep import cutout_kind, encode_cutout, prepare_save, with_known

logger = logging.getLogger("closette.garment")

KEEP_PHOTOS = 6
KEEP_SECONDS = 30 * 60


class PhotoExpired(Exception):
    """The server no longer has this photo. Send it again."""


class Photo:
    def __init__(self, photo_id: str, image) -> None:
        self.id = photo_id
        self.image = image
        self.used = time.monotonic()
        self.analysis: Future | None = None
        self.cutouts: dict[str, Future] = {}


class Photos:
    def __init__(self, pipeline: Callable) -> None:
        self._pipeline = pipeline
        self._photos: OrderedDict[str, Photo] = OrderedDict()
        self._lock = threading.Lock()
        # Apart, so a cutout never makes the next photo wait in line.
        self._reading = ThreadPoolExecutor(1, thread_name_prefix="read")
        self._cutting = ThreadPoolExecutor(1, thread_name_prefix="cutout")

    def add(self, data: bytes) -> Photo:
        """Raises InvalidImage."""
        photo_id = hashlib.sha256(data).hexdigest()
        with self._lock:
            known = self._find(photo_id)
        if known:
            return known
        image = load_image(data, max_side=PHOTO_MAX_SIDE)
        with self._lock:
            known = self._find(photo_id)
            if known is None:
                known = self._photos[photo_id] = Photo(photo_id, image)
                while len(self._photos) > KEEP_PHOTOS:
                    self._photos.popitem(last=False)
            return known

    def get(self, photo_id: str) -> Photo:
        with self._lock:
            photo = self._find(photo_id)
        if photo is None:
            raise PhotoExpired(photo_id)
        return photo

    def _find(self, photo_id: str) -> Photo | None:
        now = time.monotonic()
        for key in [key for key, item in self._photos.items() if now - item.used > KEEP_SECONDS]:
            del self._photos[key]
        photo = self._photos.get(photo_id)
        if photo is not None:
            photo.used = now
            self._photos.move_to_end(photo_id)
        return photo

    def analyze(self, photo: Photo, k: int = 6) -> Future:
        """What the piece is. Starts the cutout as well."""
        with self._lock:
            if photo.analysis is None or _broken(photo.analysis):
                photo.analysis = self._reading.submit(self._analyze, photo, k)
            return photo.analysis

    def _analyze(self, photo: Photo, k: int) -> dict:
        result = analyze_photo(self._pipeline(), photo.image, k=k)
        if result.get("subcategory"):
            self._cutout(photo, {key: result.get(key) for key in ("category", "subcategory", "bbox")})
        return {**result, "photo_id": photo.id}

    def _cutout(self, photo: Photo, garment: dict) -> Future:
        kind = cutout_kind(garment)
        with self._lock:
            job = photo.cutouts.get(kind)
            if job is None or _broken(job):
                job = photo.cutouts[kind] = self._cutting.submit(self._cut, photo, garment)
            return job

    def _cut(self, photo: Photo, garment: dict) -> dict:
        started = time.perf_counter()
        known = {**garment, "box": garment.get("box") or garment.get("bbox")}
        prepared = prepare_save(self._pipeline(), photo.image, known=known)
        payload = prepared.payload
        if prepared.cutout is not None:
            data, mime = encode_cutout(prepared.cutout)
            payload["cutout_base64"] = base64.b64encode(data).decode("ascii")
            payload["cutout_mime"] = mime
        if prepared.source is not None:
            # Kept privately, so the user can fix the cutout later.
            payload["source_base64"] = base64.b64encode(prepared.source).decode("ascii")
        logger.info("cutout %s ready in %.1f s", photo.id[:8], time.perf_counter() - started)
        return payload

    def save_prep(self, photo: Photo, known: dict) -> dict:
        """The finished cutout with what the user confirmed. Waits if it isn't ready."""
        return with_known(self._cutout(photo, known).result(), known)


def _broken(job: Future) -> bool:
    """Failed for a reason that trying again can fix. A dark photo stays dark."""
    if not job.done():
        return False
    if job.cancelled():
        return True
    error = job.exception()
    if error is not None:
        return not isinstance(error, BadLighting)
    return (job.result().get("appearance") or {}).get("status") == "failed"
