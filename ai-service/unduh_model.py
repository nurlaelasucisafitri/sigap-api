from pathlib import Path
from urllib.request import urlretrieve

target = Path(__file__).parent / "models" / "yolo26m_face_lp.pt"
if not target.exists():
    print("Mengunduh model wajah (sekitar 130 MB)...")
    tmp = target.with_suffix(".part")
    urlretrieve("https://github.com/H-Held/yolo26-license-plate-face-detection/releases/latest/download/yolo26m_face_lp.pt", tmp)
    tmp.rename(target)
print("Model siap.")
