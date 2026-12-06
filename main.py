"""FastAPI app: auth + PDF upload + RAG Q&A + flashcards, and serves the frontend."""
import json
import os
import sys
import uuid
from pathlib import Path

from contextlib import asynccontextmanager

from dotenv import load_dotenv

BASE_DIR = Path(__file__).resolve().parent
load_dotenv(BASE_DIR.parent / ".env")

from fastapi import Depends, FastAPI, File, HTTPException, UploadFile  # noqa: E402
from fastapi.staticfiles import StaticFiles  # noqa: E402
from pydantic import BaseModel, Field  # noqa: E402

sys.path.insert(0, str(BASE_DIR))  # allow `uvicorn backend.main:app` from the project root

import auth  # noqa: E402
import rag  # noqa: E402
from database import db, init_db  # noqa: E402

UPLOAD_DIR = BASE_DIR / "data" / "uploads"
MAX_UPLOAD_MB = 25
FRONTEND_DIR = BASE_DIR.parent / "frontend"


@asynccontextmanager
async def lifespan(_app: FastAPI):
    UPLOAD_DIR.mkdir(parents=True, exist_ok=True)
    rag.INDEX_DIR.mkdir(parents=True, exist_ok=True)
    init_db()
    yield


app = FastAPI(title="AI Study Assistant", lifespan=lifespan)


# ---------- schemas ----------
class SignupIn(BaseModel):
    name: str = Field(min_length=1, max_length=80)
    email: str = Field(min_length=3, max_length=200)
    password: str = Field(min_length=6, max_length=128)


class LoginIn(BaseModel):
    email: str
    password: str


class AskIn(BaseModel):
    question: str = Field(min_length=2, max_length=2000)


class FlashcardsIn(BaseModel):
    count: int = Field(default=12, ge=4, le=30)


# ---------- helpers ----------
def get_owned_doc(doc_id: str, user_id: int):
    with db() as conn:
        row = conn.execute(
            "SELECT * FROM documents WHERE id = ? AND user_id = ?", (doc_id, user_id)
        ).fetchone()
    if row is None:
        raise HTTPException(404, "Document not found.")
    return row


def doc_json(row) -> dict:
    return {
        "id": row["id"],
        "filename": row["filename"],
        "pages": row["pages"],
        "chunks": row["chunks"],
        "has_flashcards": bool(row["flashcards"]),
    }


def ai_error(exc: Exception) -> HTTPException:
    msg = str(exc)
    low = msg.lower()
    if "GROQ_API_KEY" in msg or ("groq" in low and ("401" in msg or "invalid api key" in low)):
        return HTTPException(500, "The Groq API key is missing or invalid. Check GROQ_API_KEY in your .env file.")
    if "GEMINI_API_KEY" in msg or "API_KEY_INVALID" in msg:
        return HTTPException(500, "The Gemini API key (used for PDF indexing) is missing or invalid. Check your .env file.")
    if "429" in msg or "rate limit" in low or "quota" in low or "RESOURCE_EXHAUSTED" in msg:
        return HTTPException(429, "AI rate limit reached. Wait a minute and try again.")
    if "model" in low and ("decommissioned" in low or "not found" in low or "does not exist" in low):
        return HTTPException(502, "The configured AI model is unavailable. Change GROQ_MODEL in your .env file.")
    return HTTPException(502, f"The AI request failed: {msg[:200]}")


@app.get("/api/health")
def health():
    return {
        "ok": True,
        "groq_key_set": bool(os.getenv("GROQ_API_KEY")),
        "gemini_key_set": bool(os.getenv("GEMINI_API_KEY") or os.getenv("GOOGLE_API_KEY")),
    }


# ---------- auth ----------
@app.post("/api/auth/signup")
def signup(body: SignupIn):
    email = body.email.strip().lower()
    if "@" not in email or "." not in email.split("@")[-1]:
        raise HTTPException(422, "Enter a valid email address.")
    with db() as conn:
        if conn.execute("SELECT 1 FROM users WHERE email = ?", (email,)).fetchone():
            raise HTTPException(409, "An account with this email already exists. Log in instead.")
        cur = conn.execute(
            "INSERT INTO users (name, email, password_hash) VALUES (?, ?, ?)",
            (body.name.strip(), email, auth.hash_password(body.password)),
        )
        user_id = cur.lastrowid
    return {"token": auth.create_token(user_id), "user": {"name": body.name.strip(), "email": email}}


@app.post("/api/auth/login")
def login(body: LoginIn):
    email = body.email.strip().lower()
    with db() as conn:
        row = conn.execute("SELECT * FROM users WHERE email = ?", (email,)).fetchone()
    if row is None or not auth.verify_password(body.password, row["password_hash"]):
        raise HTTPException(401, "Incorrect email or password.")
    return {"token": auth.create_token(row["id"]), "user": {"name": row["name"], "email": row["email"]}}


@app.get("/api/me")
def me(user: dict = Depends(auth.current_user)):
    return user


# ---------- documents ----------
@app.post("/api/documents")
def upload_document(file: UploadFile = File(...), user: dict = Depends(auth.current_user)):
    if not (file.filename or "").lower().endswith(".pdf"):
        raise HTTPException(422, "Only PDF files are supported.")
    data = file.file.read()
    if len(data) > MAX_UPLOAD_MB * 1024 * 1024:
        raise HTTPException(413, f"File is too large. The limit is {MAX_UPLOAD_MB} MB.")

    doc_id = uuid.uuid4().hex
    path = UPLOAD_DIR / f"{doc_id}.pdf"
    path.write_bytes(data)
    try:
        info = rag.index_pdf(str(path), doc_id)
    except ValueError as exc:
        path.unlink(missing_ok=True)
        raise HTTPException(422, str(exc))
    except Exception as exc:
        path.unlink(missing_ok=True)
        rag.delete_index(doc_id)
        raise ai_error(exc)

    with db() as conn:
        conn.execute(
            "INSERT INTO documents (id, user_id, filename, pages, chunks) VALUES (?, ?, ?, ?, ?)",
            (doc_id, user["id"], file.filename, info["pages"], info["chunks"]),
        )
        row = conn.execute("SELECT * FROM documents WHERE id = ?", (doc_id,)).fetchone()
    return doc_json(row)


@app.get("/api/documents")
def list_documents(user: dict = Depends(auth.current_user)):
    with db() as conn:
        rows = conn.execute(
            "SELECT * FROM documents WHERE user_id = ? ORDER BY created_at DESC", (user["id"],)
        ).fetchall()
    return [doc_json(r) for r in rows]


@app.delete("/api/documents/{doc_id}")
def delete_document(doc_id: str, user: dict = Depends(auth.current_user)):
    get_owned_doc(doc_id, user["id"])
    with db() as conn:
        conn.execute("DELETE FROM documents WHERE id = ?", (doc_id,))
    (UPLOAD_DIR / f"{doc_id}.pdf").unlink(missing_ok=True)
    rag.delete_index(doc_id)
    return {"ok": True}


# ---------- Q&A ----------
@app.post("/api/documents/{doc_id}/ask")
def ask(doc_id: str, body: AskIn, user: dict = Depends(auth.current_user)):
    get_owned_doc(doc_id, user["id"])
    try:
        return rag.answer_question(doc_id, body.question.strip())
    except Exception as exc:
        raise ai_error(exc)


# ---------- flashcards ----------
@app.get("/api/documents/{doc_id}/flashcards")
def get_flashcards(doc_id: str, user: dict = Depends(auth.current_user)):
    row = get_owned_doc(doc_id, user["id"])
    return {"cards": json.loads(row["flashcards"]) if row["flashcards"] else []}


@app.post("/api/documents/{doc_id}/flashcards")
def generate_flashcards(doc_id: str, body: FlashcardsIn, user: dict = Depends(auth.current_user)):
    get_owned_doc(doc_id, user["id"])
    try:
        cards = rag.make_flashcards(doc_id, body.count)
    except Exception as exc:
        raise ai_error(exc)
    with db() as conn:
        conn.execute("UPDATE documents SET flashcards = ? WHERE id = ?", (json.dumps(cards), doc_id))
    return {"cards": cards}


# Serve the frontend (must be mounted last)
app.mount("/", StaticFiles(directory=FRONTEND_DIR, html=True), name="frontend")
