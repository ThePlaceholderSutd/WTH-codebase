import os
import json
import shutil
import subprocess
import tempfile
import pickle
import time
import wave

os.environ["HF_HUB_OFFLINE"] = "1"
os.environ["TRANSFORMERS_OFFLINE"] = "1"

import numpy as np
import torch
import serial
import requests
from transformers import pipeline
from transformers.utils import logging as hf_logging
from sentence_transformers import SentenceTransformer
from pathlib import Path

hf_logging.set_verbosity_error()
BASE= Path(__file__).resolve().parent.parent.parent
PORT = "/dev/ttyACM0"
BAUD_RATE = 115200
WHISPER_DIR = os.path.join(BASE, "whisper-tiny")

USE_SERVER = True                             # False = skip Flask, print placeholder answers
API_URL = "http://localhost:5000/api/ask"     # Flask on Windows + WSL2: use the Windows host IP
SPEAK = True                                  # speak answers with espeak (skipped if not installed)
MAX_SECONDS = 20                              # safety cutoff if the button release is lost
MIN_SECONDS = 0.4                             # ignore accidental taps

target_cols = [
    'appliance', 'appliance_category', 'intent', 'situation',
    'action', 'attribute', 'time_context',
    'utterance_type', 'scope'
]

emb_model = SentenceTransformer(os.path.join(BASE, "local_model"))
with open(("reg_model/cater.pkl"), "rb") as f:
    model = pickle.load(f)
with open(("reg_model/encode.pkl"), "rb") as f:
    encoder = pickle.load(f)

asr = pipeline(
    "automatic-speech-recognition",
    model=WHISPER_DIR,
    device=0 if torch.cuda.is_available() else -1,
)

ser = serial.Serial(PORT, BAUD_RATE, timeout=0.1)
time.sleep(2)
ser.reset_input_buffer()

# recording state
rec_proc = None
rec_tmp = None
rec_path = None
rec_start = 0.0


def send_to_esp(message):
    if isinstance(message, (dict, list)):
        message = json.dumps(message, separators=(",", ":"))
    ser.write((message + "\n").encode("utf-8"))
    ser.flush()


def load_wav(path):
    try:
        with wave.open(path, "rb") as w:
            sr = w.getframerate()
            frames = w.readframes(w.getnframes())
    except Exception:
        # header not finalized: skip the 44-byte header, assume 16 kHz mono
        with open(path, "rb") as f:
            f.seek(44)
            frames = f.read()
        sr = 16000
    frames = frames[: len(frames) // 2 * 2]
    audio = np.frombuffer(frames, dtype=np.int16).astype(np.float32) / 32768.0
    return audio, sr


def start_recording():
    global rec_proc, rec_tmp, rec_path, rec_start
    if rec_proc:
        return
    rec_tmp = tempfile.TemporaryDirectory()
    rec_path = os.path.join(rec_tmp.name, "mic_audio.wav")
    rec_proc = subprocess.Popen(
        ["parecord", "--channels=1", "--rate=16000", "--file-format=wav", rec_path],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        start_new_session=True,
    )
    rec_start = time.time()
    print("Recording... (release the button when done)")


def stop_recording():
    """Stop parecord and return (audio, sample_rate), or None."""
    global rec_proc, rec_tmp
    if not rec_proc:
        return None
    rec_proc.terminate()
    try:
        rec_proc.wait(timeout=3)
    except subprocess.TimeoutExpired:
        rec_proc.kill()
    rec_proc = None
    try:
        if not os.path.exists(rec_path) or os.path.getsize(rec_path) < 1000:
            return None
        audio, sr = load_wav(rec_path)
    finally:
        rec_tmp.cleanup()
    if len(audio) / sr < MIN_SECONDS:
        return None
    return audio, sr


def get_reply(payload):
    """payload = classifier labels + 'text' (what Whisper heard). Asks Flask /api/ask."""
    if USE_SERVER:
        try:
            r = requests.post(API_URL, json=payload, timeout=5)
            r.raise_for_status()
            return r.json()
        except Exception as e:
            print("Server error:", e)
            return {"answer": "Sorry, I couldn't reach the server.", "action": None}

    appliance = payload.get("appliance", "unknown").replace("_", " ")
    intent = payload.get("intent", "unknown").replace("_", " ")
    return {"answer": f"I understood: {appliance}, {intent}.", "action": None}


def speak(text):
    if SPEAK and shutil.which("espeak"):
        subprocess.run(["espeak", text],
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def process(audio, sr):
    text = asr(
        {"raw": audio, "sampling_rate": sr},
        generate_kwargs={"language": "en", "task": "transcribe"},
    )["text"].strip()
    if not text:
        print("No speech detected.")
        return
    print("Heard:", text)

    emb = emb_model.encode(text).reshape(1, -1)
    decoded = encoder.inverse_transform(model.predict(emb))
    labels = {k: str(v) for k, v in zip(target_cols, decoded[0])}
    print("Labels:", labels)

    reply = get_reply({**labels, "text": text})      # text lets the server catch a wrong appliance label
    print("Answer:", reply["answer"])
    send_to_esp({"say": reply["answer"], "action": reply.get("action"), "labels": labels})
    speak(reply["answer"])


def finish_recording():
    result = stop_recording()
    if result is None:
        print("Too short or no audio, ignored.")
        return
    process(*result)
    ser.reset_input_buffer()      # drop presses made while busy


print(f"Port open: {ser.port} @ {ser.baudrate}")
print(f"Server: {API_URL if USE_SERVER else 'OFF (labels only)'}")
print("Ready. Hold the button to talk (Ctrl+C to quit)...")
try:
    while True:
        line = ser.readline().decode("utf-8", errors="replace").strip()
        if line == "BTN_DOWN":
            start_recording()
        elif line == "BTN_UP":
            finish_recording()
            print("Ready.")
        elif line:
            print("ESP:", line)

        if rec_proc and time.time() - rec_start > MAX_SECONDS:
            print("Max recording time reached.")
            finish_recording()
            print("Ready.")
except KeyboardInterrupt:
    pass
finally:
    if rec_proc:
        rec_proc.terminate()
    ser.close()