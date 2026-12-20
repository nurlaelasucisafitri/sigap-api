"""Layanan blur wajah & plat nomor SIGAP (dari notebook Colab, dijalankan lokal)."""
import io
import json
from pathlib import Path

import cv2
import numpy as np
from fastapi import FastAPI, File, HTTPException, UploadFile
from fastapi.responses import Response
from PIL import Image, ImageOps
from ultralytics import YOLO

MODELS = Path(__file__).parent / "models"
face_lp = YOLO(MODELS / "yolo26m_face_lp.pt")    # wajah + plat (model dari Colab)
plate_id = YOLO(MODELS / "plat_indonesia.pt")    # tambahan: plat hitam & putih Indonesia

# Ambang dibuat rendah: untuk privasi, salah blur lebih baik daripada terlewat.
FACE_CONF = 0.25
PLATE_CONF = 0.25
PADDING = 0.10  # kotak diperlebar 10% agar tepi wajah/plat ikut tertutup

app = FastAPI(title="SIGAP Image Processing API")


def detect(image):
    """Kembalikan daftar (label, confidence, x1, y1, x2, y2)."""
    found = []
    for box in face_lp.predict(image, conf=min(FACE_CONF, PLATE_CONF), imgsz=1280, verbose=False)[0].boxes:
        label = "face" if int(box.cls[0]) == 0 else "plate"
        conf = float(box.conf[0])
        if conf >= (FACE_CONF if label == "face" else PLATE_CONF):
            found.append((label, conf, *box.xyxy[0].tolist()))
    for box in plate_id.predict(image, conf=PLATE_CONF, imgsz=960, verbose=False)[0].boxes:
        found.append(("plate", float(box.conf[0]), *box.xyxy[0].tolist()))
    return found


def blur(image, found):
    output = image.copy()
    h, w = output.shape[:2]
    for _, _, x1, y1, x2, y2 in found:
        px, py = (x2 - x1) * PADDING, (y2 - y1) * PADDING
        x1, y1 = max(0, int(x1 - px)), max(0, int(y1 - py))
        x2, y2 = min(w, int(x2 + px) + 1), min(h, int(y2 + py) + 1)
        if x2 - x1 < 3 or y2 - y1 < 3:
            continue
        area = output[y1:y2, x1:x2]
        # Kekuatan blur mengikuti ukuran objek; kernel tetap 51x51 terlalu lemah untuk wajah besar.
        sigma = max(8, max(area.shape[:2]) / 6)
        output[y1:y2, x1:x2] = cv2.GaussianBlur(area, (0, 0), sigma)
    return output


@app.get("/")
def home():
    return {"message": "SIGAP Image Processing API aktif"}


@app.post("/anonymize")
def anonymize(file: UploadFile = File(...)):
    try:
        # exif_transpose: foto HP sering tersimpan miring, harus ditegakkan dulu.
        picture = ImageOps.exif_transpose(Image.open(io.BytesIO(file.file.read()))).convert("RGB")
    except Exception:
        raise HTTPException(400, "Gambar tidak dapat dibaca")
    image = cv2.cvtColor(np.array(picture), cv2.COLOR_RGB2BGR)

    found = detect(image)
    ok, encoded = cv2.imencode(".jpg", blur(image, found), [cv2.IMWRITE_JPEG_QUALITY, 90])
    if not ok:
        raise HTTPException(500, "Gagal memproses gambar")

    summary = {
        "faces": sum(f[0] == "face" for f in found),
        "plate_boxes": sum(f[0] == "plate" for f in found),
    }
    return Response(encoded.tobytes(), media_type="image/jpeg",
                    headers={"X-Detected-Objects": json.dumps(summary)})
