"""RAG pipeline with LangChain: Groq for answers/flashcards, Gemini for embeddings.

PDF -> pages -> chunks -> Gemini embeddings -> FAISS index (one per document)
Question -> top-k similar chunks -> Groq LLM answers using only those chunks.
Flashcards -> chunks sampled across the whole document -> structured Groq output.
"""
import os
import shutil
from pathlib import Path
from typing import List

from langchain_community.document_loaders import PyPDFLoader
from langchain_community.vectorstores import FAISS
from langchain_core.output_parsers import StrOutputParser
from langchain_core.prompts import ChatPromptTemplate
from langchain_google_genai import GoogleGenerativeAIEmbeddings
from langchain_groq import ChatGroq
from langchain_text_splitters import RecursiveCharacterTextSplitter
from pydantic import BaseModel, Field

INDEX_DIR = Path(__file__).resolve().parent / "data" / "indexes"
TOP_K = 5


def _api_key() -> str:
    key = os.getenv("GEMINI_API_KEY") or os.getenv("GOOGLE_API_KEY")
    if not key:
        raise RuntimeError("GEMINI_API_KEY is not set. Add it to your .env file.")
    return key


def _groq_key() -> str:
    key = os.getenv("GROQ_API_KEY")
    if not key:
        raise RuntimeError("GROQ_API_KEY is not set. Add it to your .env file.")
    return key


def _embeddings() -> GoogleGenerativeAIEmbeddings:
    return GoogleGenerativeAIEmbeddings(
        model=os.getenv("GEMINI_EMBED_MODEL", "models/gemini-embedding-001"),
        google_api_key=_api_key(),
    )


def _llm(temperature: float = 0.2) -> ChatGroq:
    return ChatGroq(
        model=os.getenv("GROQ_MODEL", "openai/gpt-oss-120b"),
        temperature=temperature,
        api_key=_groq_key(),
        max_retries=2,
    )


# ---------- indexing ----------
def index_pdf(pdf_path: str, doc_id: str) -> dict:
    pages = PyPDFLoader(pdf_path).load()
    pages = [p for p in pages if p.page_content.strip()]
    if not pages:
        raise ValueError(
            "No readable text found in this PDF. Scanned PDFs need OCR before upload."
        )
    splitter = RecursiveCharacterTextSplitter(chunk_size=1000, chunk_overlap=150)
    chunks = splitter.split_documents(pages)
    store = FAISS.from_documents(chunks, _embeddings())
    store.save_local(str(INDEX_DIR / doc_id))
    return {"pages": len(pages), "chunks": len(chunks)}


def delete_index(doc_id: str) -> None:
    shutil.rmtree(INDEX_DIR / doc_id, ignore_errors=True)


def _load_store(doc_id: str) -> FAISS:
    # The index files are created by this app, so loading them is safe.
    return FAISS.load_local(
        str(INDEX_DIR / doc_id), _embeddings(), allow_dangerous_deserialization=True
    )


# ---------- question answering ----------
QA_PROMPT = ChatPromptTemplate.from_messages(
    [
        (
            "system",
            "You are a patient study assistant. Answer the student's question using ONLY "
            "the context taken from their PDF. Explain clearly and simply, and use short "
            "bullet points or steps when that helps. If the context does not contain the "
            "answer, say that the PDF does not cover it - do not guess.\n\n"
            "Context:\n{context}",
        ),
        ("human", "{question}"),
    ]
)


def answer_question(doc_id: str, question: str) -> dict:
    store = _load_store(doc_id)
    hits = store.similarity_search(question, k=TOP_K)
    context = "\n\n".join(
        f"[Page {h.metadata.get('page', 0) + 1}]\n{h.page_content}" for h in hits
    )
    chain = QA_PROMPT | _llm(0.2) | StrOutputParser()
    answer = chain.invoke({"context": context, "question": question})
    pages = sorted({h.metadata.get("page", 0) + 1 for h in hits})
    return {"answer": answer, "pages": pages}


# ---------- flashcards ----------
class Flashcard(BaseModel):
    question: str = Field(description="A clear question testing one key idea")
    answer: str = Field(description="A short, accurate answer (1-3 sentences)")


class FlashcardSet(BaseModel):
    cards: List[Flashcard]


FLASHCARD_PROMPT = ChatPromptTemplate.from_messages(
    [
        (
            "system",
            "You create flashcards for students. From the study material below, write "
            "exactly {count} flashcards covering the most important concepts, definitions, "
            "formulas and facts. Spread them across the whole material. Each card tests "
            "one idea; questions must make sense on their own. Use only the material.\n\n"
            "Material:\n{material}",
        ),
        ("human", "Create the flashcards."),
    ]
)


def make_flashcards(doc_id: str, count: int = 12) -> list:
    store = _load_store(doc_id)
    docs = list(store.docstore._dict.values())
    docs.sort(key=lambda d: (d.metadata.get("page", 0), d.metadata.get("start_index", 0)))
    max_chunks = 30
    if len(docs) > max_chunks:  # sample evenly so the whole PDF is represented
        step = len(docs) / max_chunks
        docs = [docs[int(i * step)] for i in range(max_chunks)]
    material = "\n\n".join(d.page_content for d in docs)
    chain = FLASHCARD_PROMPT | _llm(0.3).with_structured_output(FlashcardSet)
    result = chain.invoke({"count": count, "material": material})
    return [c.model_dump() for c in result.cards]
