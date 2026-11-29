from sentence_transformers import SentenceTransformer
import os 
from pathlib import Path
BASE= Path(__file__).resolve().parent.parent.parent
model = SentenceTransformer(
    "all-MiniLM-L6-v2", trust_remote_code=True
)
model.save(os.path.join(BASE,"local_model"))
print("Choose a model first")