# StudyMate AI

StudyMate AI is a full-stack, grounded academic study workspace built with React, Express, SQLite, Firebase Authentication/Firestore, and the Google Gemini API. Students can upload lecture PDFs, Word documents (DOCX), and plain-text notes (TXT)—including scanned PDFs via Gemini Vision OCR—and turn them into cited Q&A chats, interactive page-highlighted source inspection, adaptive multiple-choice quizzes, spaced-repetition flashcards, document summaries, and automated RAG quality benchmarks.

---

## Key Features

- **Three-Pane Study Workspace**: Left sidebar navigation & document library, central study workspace (Chat, Quizzes, Flashcards, History, Settings), and a slide-out right PDF/source viewer.
- **Interactive PDF & Source Viewer**: Uses PDF.js to render uploaded PDFs with page navigation, zoom controls, yellow text-layer highlighting of retrieved chunks, and sentence-level fallback matching (plus formatted page text views for DOCX/TXT).
- **Hybrid RAG Retrieval + Reranking**: Combines dense vector similarity (`gemini-embedding-2`) with BM25 lexical scoring, reranks the top 10 candidates down to the best 4 chunks with Gemini, and streams grounded answers with clickable `Page N` citation chips.
- **Multi-Document Search**: Toggle **Search all documents** in Chat to query across every uploaded file simultaneously, with citations showing both file name and page number.
- **Scanned PDF OCR**: Automatically detects PDFs without extractable text, renders pages on the client with a live progress bar, and extracts page text via Gemini multimodal OCR.
- **Adaptive Study Suite**:
  - **Quizzes**: 5, 10, 15, or 20 questions in Easy, Medium, or Hard difficulty, plus **Practice weak areas** quizzes focused on missed questions.
  - **Flashcards**: Auto-generated flip cards with SM-2-style spaced-repetition review (`Again`, `Good`, `Easy`) persisted in Firestore.
  - **Summaries & PDF Export**: One-click key-point summaries and downloadable PDF exports for summaries, flashcards, and graded quiz reports.
- **RAG Evaluation Benchmark (Settings → Evaluation)**: Run up to 20 test questions with expected answers through the live RAG pipeline, grade every response as `correct`, `partly_correct`, or `wrong`, inspect retrieved sources and failures, and compare saved runs side-by-side (`Run A` vs `Run B`).
- **Light & Dark Mode**: Seamless light/dark workspace persisted per user across reloads and logins.

---

## Screenshots

| Workspace View | Preview Placeholder |
| :--- | :--- |
| **Three-Pane Chat & Highlighted PDF Viewer** | `![Chat and PDF Source Highlighting](docs/screenshots/chat-workspace.png)` |
| **Adaptive Quiz Generator & Explanations** | `![Quiz Generator](docs/screenshots/quizzes-view.png)` |
| **Spaced-Repetition Flashcards** | `![Flashcards Review](docs/screenshots/flashcards-view.png)` |
| **Settings — RAG Evaluation & Run Comparison** | `![RAG Evaluation Benchmark](docs/screenshots/rag-evaluation.png)` |
| **Dark Mode Workspace** | `![Dark Mode](docs/screenshots/dark-mode.png)` |

---

## Architecture Diagram

```mermaid
flowchart TB
    subgraph Client ["React 19 + Vite SPA (Browser)"]
        UI["Workspace UI<br/>(Chat, Quizzes, Flashcards, History, Settings/Eval)"]
        PDFJS["PDF.js Renderer &<br/>Client OCR Page Rasterizer"]
        IDB["IndexedDB Cache<br/>(Uploaded PDF Blobs)"]
        FBClient["Firebase Auth & Firestore SDK<br/>(Profiles, Chats, Summaries, Flashcards, Quizzes, Eval Runs)"]
    end

    subgraph Server ["Express + Node.js API Server (server.ts)"]
        AuthMW["Firebase ID Token Verifier<br/>& Session Middleware"]
        RateLimit["Per-User Rate Limiter<br/>(30 questions/hr, 10 uploads/24h)"]
        Validator["File Magic-Byte Validator<br/>& Input Sanitizer (<= 20 MB)"]
        Ingest["Document Parser & Chunker<br/>(PDF.js / Mammoth DOCX / TXT / 800-char overlap)"]
        HybridSearch["Hybrid Retriever<br/>(Cosine Vector + BM25 Top-10 Merge)"]
        EvalRunner["RAG Evaluation Runner<br/>(SSE Streaming + LLM Grader)"]
    end

    subgraph Storage ["Local Persistence & Cloud Services"]
        SQLite["better-sqlite3 Database<br/>(Documents, Chunks + Embeddings, Chats, Quizzes, Evaluations, Usage)"]
        Gemini["Google Gemini API (@google/genai)<br/>• gemini-embedding-2 (Paced 80 req/min)<br/>• gemini-4-hydrogen (Primary)<br/>• gemini-3.5-flash-lite (Fallback)"]
        FirestoreDB["Cloud Firestore & Security Rules<br/>(Owner-strict /users/{uid}/...)"]
    end

    UI -->|"Bearer Token + SSE/REST"| AuthMW
    PDFJS -->|"Scanned Page Images"| Validator
    PDFJS <--> IDB
    UI <-->|"Owner-Scoped Sync"| FBClient
    FBClient <--> FirestoreDB

    AuthMW --> RateLimit --> Validator
    Validator --> Ingest --> Gemini
    Ingest --> SQLite

    RateLimit --> HybridSearch
    HybridSearch <--> SQLite
    HybridSearch -->|"Top 10 -> Rerank Top 4"| Gemini
    EvalRunner --> HybridSearch
    EvalRunner --> Gemini
    EvalRunner --> SQLite
```

---

## Tech Stack

| Layer | Technology | Purpose |
| :--- | :--- | :--- |
| **Frontend** | React 19, TypeScript, Vite 8 | Single-page workspace UI and state management |
| **Styling & UI** | Tailwind CSS v4 (`@tailwindcss/vite`), Lucide React, Motion | Utility-first light/dark styling, icons, flashcard animations |
| **PDF & File Tooling** | `pdfjs-dist`, `mammoth`, `jsPDF` | PDF rendering/text-layer highlighting, DOCX text parsing, PDF report export |
| **Backend Server** | Node.js, Express 4, `tsx`, `multer` | API routes, chunked file uploads, SSE streaming, security headers |
| **Local Database & Vector Store** | `better-sqlite3` | Document chunks, float32 embedding vectors, chats, quizzes, evaluation runs, rate-limit logs |
| **Authentication & Cloud Sync** | Firebase Auth + Cloud Firestore (`firebase`, `firebase-admin`) | Email/password auth, email verification, per-user Firestore persistence & strict rules |
| **AI Models** | `@google/genai` (`gemini-embedding-2`, `gemini-4-hydrogen`, `gemini-3.5-flash-lite`) | Text embeddings, Vision OCR, query rewriting, chunk reranking, grounded Q&A, quizzes, grading |

---

## Setup Steps

### Prerequisites

- **Node.js** v20+ and **npm**
- A **Google Gemini API key**
- A **Firebase project** with Email/Password Authentication and Cloud Firestore enabled (config stored in `firebase-applet-config.json`)

### Local Development

1. **Install dependencies**:
   ```bash
   npm install
   ```

2. **Configure environment variables**:
   Copy `.env.example` to `.env` and fill in your credentials:
   ```bash
   cp .env.example .env
   ```

3. **Start the development server** (runs Express API + Vite middleware on port `3000`):
   ```bash
   npm run dev
   ```

4. **Type-check & build for production**:
   ```bash
   npm run lint
   npm run build
   npm start
   ```

5. **Run Firestore & Storage security rule tests**:
   ```bash
   npx eslint DRAFT_firestore.rules firestore.rules && npx tsx firestore.rules.test.ts
   ```

---

## Environment Variables

| Variable | Required | Description |
| :--- | :--- | :--- |
| `GEMINI_API_KEY` | Yes | Server-side Google Gemini API key (never exposed to client bundles). |
| `APP_URL` | Optional | Public URL of the deployed StudyMate AI instance. |
| `PORT` | Optional | HTTP server port (defaults to `3000`). |
| `JWT_SECRET` | Optional | Secret for fallback local session tokens when Firebase ID tokens are not used. |

---

## RAG Pipeline Explained Step by Step

1. **Upload & Validation (`server/security.ts`, `server/pdf.ts`)**
   - Files are uploaded in 4 MB chunks up to a strict **20 MB** maximum.
   - Server validates extensions, MIME types, and binary magic bytes (PDF `%PDF`, DOCX ZIP header `PK\x03\x04`, or UTF-8 TXT without null bytes).
   - Daily upload quota is enforced at **10 uploads per 24 hours per user**.

2. **Text Extraction & Scanned PDF OCR (`src/utils/pdfOcr.ts`, `server/gemini.ts`)**
   - **PDFs**: Text is extracted page-by-page using PDF.js. If average extractable characters per page fall below the threshold, StudyMate AI triggers client-side page rasterization with a **"Scanning pages"** progress bar and runs Gemini Vision OCR (`gemini-4-hydrogen` with `gemini-3.5-flash-lite` fallback).
   - **DOCX & TXT**: Extracted with `mammoth` or UTF-8 decoding and paginated cleanly into logical study pages.

3. **Page-Aware Chunking (`server/pdf.ts`)**
   - Each page is split into overlapping **800-character** chunks (with overlap preserving boundary sentences) tagged with `page_number`, `chunk_index`, and `document_id`.

4. **Rate-Paced Embedding Generation (`server/gemini.ts`)**
   - Chunks are embedded in batches of 20 using `gemini-embedding-2`.
   - A sliding-window quota pacer caps throughput under the free-tier limit (`80` embed requests per 62-second window), respects server `RetryInfo.retryDelay` hints on `HTTP 429`, and retries gracefully without failing large documents.

5. **Conversation Memory & Query Rewriting (`server/gemini.ts`)**
   - When follow-up chat questions reference prior turns, Gemini rewrites the latest prompt using the last 6 messages into a standalone retrieval query.

6. **Hybrid Search: Vector Cosine + BM25 (`server/vectorStore.ts`)**
   - Dense cosine similarity scores between the query embedding and stored chunk vectors are normalized and blended with BM25 term-frequency / inverse-document-frequency scores across either the selected document or **all user documents**.
   - Returns the top **10** hybrid candidates.

7. **LLM Reranking (`server/gemini.ts`)**
   - Gemini scores and reranks the top 10 hybrid chunks for direct relevance to the user's question and selects the best **4** chunks.

8. **Grounded Generation, Citations & PDF Highlighting (`server.ts`, `src/components/SourcePanel.tsx`)**
   - Gemini streams the response via Server-Sent Events (SSE) using only the 4 reranked chunks. If the answer is missing from the context, the model explicitly states so.
   - Clicking any `Page N` citation chip opens the right PDF viewer at that exact page and highlights the matching retrieved excerpts in semi-transparent yellow on the PDF.js text layer.

---

## Evaluation Results

StudyMate AI includes an interactive evaluation harness under **Settings → Evaluation** that executes up to **20 test questions** end-to-end through `embedTexts → queryHybridTopChunks → rerankChunksWithGemini → generateRagAnswerOnce` and scores each generated answer against expected answers using Gemini (`correct` = 1.0, `partly_correct` = 0.5, `wrong` = 0.0). Runs are persisted in SQLite and Cloud Firestore for version-to-version comparison.

### Benchmark Summary Template

| Run Label | Pipeline Configuration | Questions | Correct | Partly Correct | Wrong | Accuracy |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: |
| `v1 - Baseline` | Hybrid search (top 10) + Gemini rerank (top 4), 800-char chunks | 20 | — | — | — | *Run in Settings → Evaluation* |
| `v2 - Candidate` | Post-OCR / updated document chunking comparison | 20 | — | — | — | *Compare via Run A vs Run B* |

> **How to populate your project metrics**: Open **Settings → Evaluation**, select an indexed document, enter or paste 20 Q&A benchmark pairs, enter a version label (e.g., `v1 Baseline`), and click **Run evaluation**. Export or record your accuracy percentage, retrieved page citations, and per-question failure analysis directly from the results table.

---

## Limitations

- **Gemini Free-Tier Quotas**: Embedding large textbooks (>80 chunks/minute) or running back-to-back 20-question evaluations may encounter Gemini API rate limits (`HTTP 429`), during which the pacer waits for quota reset windows up to configured request timeouts.
- **In-Memory Chunk Vectors**: Embeddings are persisted in SQLite and scored in Node memory per user/document, which scales cleanly for personal study libraries (hundreds of documents) but is not intended for multi-million-vector enterprise corpora.
- **Local SQLite + Client PDF Blob Storage**: Full original PDF files for client-side PDF.js rendering are cached in browser IndexedDB (`src/utils/pdfStorage.ts`), while extracted page texts, chunks, and metadata live on the server; clearing browser storage removes the raw PDF binary preview on that device while preserving text fallback views.
- **DOCX/TXT Pagination**: Because DOCX and plain-text files lack fixed physical page breaks, StudyMate AI segments them into approximate character-based logical pages rather than Word print-layout pages.

---

## Future Improvements

- **Cloud Object Storage for Raw PDFs**: Sync original PDF binaries to Cloud Storage for seamless cross-device PDF.js rendering.
- **Dedicated Vector Index Extension**: Migrate embedding storage to `sqlite-vec` or `pgvector` for sub-millisecond ANN retrieval at larger corpus scales.
- **Automated Regression CI**: Export/import benchmark JSON suites directly from CLI scripts for automated CI evaluation on chunking or prompt changes.
- **Collaborative Study Decks**: Optional shareable read-only flashcard decks and group study rooms backed by Firestore access lists.
