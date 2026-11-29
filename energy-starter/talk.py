import os
import sys
import json
import shutil
import select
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
from dotenv import load_dotenv
from groq import Groq
from transformers import pipeline
from transformers.utils import logging as hf_logging
from sentence_transformers import SentenceTransformer
from pathlib import Path

hf_logging.set_verbosity_error()

BASE = Path(__file__).resolve().parent.parent
PORT = "/dev/ttyACM0"
BAUD_RATE = 115200
USE_ESP = True                                # True = still send answers to the ESP over serial (output only)
WHISPER_DIR = os.path.join(BASE.parent, "whisper-tiny")
load_dotenv(os.path.join(BASE, ".env"))
USE_SERVER = True                             # False = skip Flask, print placeholder answers
API_URL = "http://localhost:5000/api/ask"     # Flask on Windows + WSL2: use the Windows host IP
SPEAK = True                                  # speak answers with espeak (skipped if not installed)
MAX_SECONDS = 20                              # auto-stop if Enter isn't pressed again
MIN_SECONDS = 0.4                             # ignore accidental taps

GROQ_MODEL = "openai/gpt-oss-120b"
GROQ_SYSTEM = ("You are a friendly voice assistant on a small home energy device. "
               "Answer in one or two short plain sentences, no lists, no markdown, no emojis.")

target_cols = [
    'appliance', 'appliance_category', 'intent', 'situation',
    'action', 'attribute', 'time_context',
    'utterance_type', 'scope'
]

emb_model = SentenceTransformer(os.path.join(BASE.parent, "local_model"))
with open("reg_model/cater.pkl", "rb") as f:
    model = pickle.load(f)
with open("reg_model/encode.pkl", "rb") as f:
    encoder = pickle.load(f)

asr = pipeline(
    "automatic-speech-recognition",
    model=WHISPER_DIR,
    device=0 if torch.cuda.is_available() else -1,
)

groq_client = Groq(timeout=8.0) if os.environ.get("GROQ_API_KEY") else None
if groq_client is None:
    print("GROQ_API_KEY not set: off-topic questions will get a fixed reply.")

# Serial is output only now (nothing is read from it)
ser = None
if USE_ESP:
    try:
        ser = serial.Serial(PORT, BAUD_RATE, timeout=0.1)
        time.sleep(2)
        print(f"ESP output port open: {ser.port} @ {ser.baudrate}")
    except Exception as e:
        print("ESP not available, continuing without it:", e)
        ser = None

# recording state
rec_proc = None
rec_tmp = None
rec_path = None
rec_start = 0.0


def send_to_esp(message):
    if ser is None:
        return
    if isinstance(message, (dict, list)):
        message = json.dumps(message, separators=(",", ":"))
    try:
        ser.write((message + "\n").encode("utf-8"))
        ser.flush()
    except Exception as e:
        print("ESP write error:", e)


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
    print(f"Recording... press Enter to stop (auto-stops after {MAX_SECONDS}s)")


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


def is_off_topic(labels):
    return (labels.get("appliance") == "not_energy_related"
            or labels.get("scope") == "out_of_scope"
            or labels.get("intent") == "out_of_scope")


def chat_answer(text):
    """Send a non-energy question to an open-source model on Groq."""
    if groq_client is None:
        return "Sorry, I can only help with your home's energy use."
    try:
        out = groq_client.chat.completions.create(
            model=GROQ_MODEL,
            messages=[{"role": "system", "content": GROQ_SYSTEM},
                      {"role": "user", "content": text}],
            max_tokens=120,
            temperature=0.5,
        )
        return out.choices[0].message.content.strip()
    except Exception as e:
        print("Groq error:", e)
        return "Sorry, I couldn't think of an answer to that."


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

    if is_off_topic(labels):
        print("Off-topic, asking Groq...")
        reply = {"answer": chat_answer(text), "action": None}
    else:
        reply = get_reply({**labels, "text": text})
    print("Answer:", reply["answer"])
    send_to_esp({"say": reply["answer"], "action": reply.get("action"), "labels": labels})
    speak(reply["answer"])


def print_appliances():
    """Show which appliances the server knows about, once at startup."""
    if not USE_SERVER:
        return
    try:
        r = requests.get(API_URL.rsplit("/", 1)[0] + "/appliances", timeout=3)
        r.raise_for_status()
        items = r.json()
    except Exception as e:
        print("Could not load appliance list:", e)
        return
    if not items:
        print("Appliances: none found yet")
        return
    print(f"Appliances ({len(items)}):")
    for it in items:
        print(f"  - {it['name']} [{'online' if it['online'] else 'offline'}] plugs: {', '.join(it['plugs'])}")


def finish_recording():
    result = stop_recording()
    if result is None:
        print("Too short or no audio, ignored.")
        return
    process(*result)


def wait_for_enter(timeout=None):
    """Block until Enter is pressed. Returns False if the timeout expired first."""
    ready, _, _ = select.select([sys.stdin], [], [], timeout)
    if ready:
        sys.stdin.readline()
        return True
    return False


print(f"Server: {API_URL if USE_SERVER else 'OFF (labels only)'}")
print_appliances()
try:
    while True:
        print("\nPress Enter to start recording (Ctrl+C to quit)...")
        wait_for_enter()                     # wait for first Enter
        start_recording()
        if not wait_for_enter(MAX_SECONDS):  # second Enter stops it
            print("Max recording time reached.")
        finish_recording()
        # discard any extra Enter presses made while processing
        while select.select([sys.stdin], [], [], 0)[0]:
            sys.stdin.readline()
except KeyboardInterrupt:
    pass
finally:
    if rec_proc:
        rec_proc.terminate()
    if ser:
        ser.close()