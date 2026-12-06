# Marginalia - AI Study Assistant

Upload a PDF, ask questions about it, and generate flashcards. Built with
**FastAPI + LangChain + Groq (LLM) + Gemini embeddings + FAISS** and a plain HTML/CSS/JS frontend with login.

## How it works (RAG)

1. **Upload** - the PDF is split into pages, then ~1000-character chunks.
2. **Embed + store** - each chunk is embedded with Gemini embeddings and saved in a FAISS index (one index per PDF).
3. **Ask** - your question is embedded, the 5 most similar chunks are retrieved, and a Groq-hosted LLM answers using only those chunks (with page numbers).
4. **Flashcards** - chunks sampled across the whole PDF are sent to the Groq LLM, which returns structured question/answer cards.

## Setup

```bash
# 1. create and activate a virtual environment
python -m venv venv
source venv/bin/activate          # Windows: venv\Scripts\activate

# 2. install dependencies
pip install -r requirements.txt

# 3. add your keys
cp .env.example .env              # Windows: copy .env.example .env
#    then open .env and paste your GROQ_API_KEY, GEMINI_API_KEY and a random JWT_SECRET

# 4. run (from the project root)
cd backend
uvicorn main:app --reload
```

Open http://127.0.0.1:8000, create an account, upload a PDF.

## Project structure

```
ai-study-assistant/
  backend/
    main.py       API routes (auth, documents, ask, flashcards) + serves frontend
    rag.py        LangChain pipeline: load, split, embed, retrieve, answer, flashcards
    auth.py       bcrypt password hashing + JWT login tokens
    database.py   SQLite tables (users, documents)
  frontend/
    index.html    login page + app layout
    style.css
    app.js
  requirements.txt
  .env.example
```

Data (SQLite DB, uploaded PDFs, FAISS indexes) is stored in `backend/data/`.

## Notes

- If a model name is rejected, change `GROQ_MODEL` (see console.groq.com/docs/models) or `GEMINI_EMBED_MODEL` in `.env`.
- Scanned (image-only) PDFs have no text and need OCR first.
- Free Groq and Gemini keys have rate limits; very large PDFs may need a minute to index.
