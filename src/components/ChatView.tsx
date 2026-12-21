import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import {
  AlertCircle,
  BookOpen,
  Check,
  Copy,
  FileText,
  History,
  Layers,
  Loader2,
  MessageSquare,
  Plus,
  RotateCw,
  Send,
  Sparkles,
  UploadCloud,
} from 'lucide-react';
import {
  fetchChatSessionDetail,
  fetchChatSessions,
  streamChatQuestion,
} from '../api';
import {
  loadDocumentChatFromFirestore,
  saveDocumentChatTurnToFirestore,
} from '../firebase';
import type {
  ChatMessage,
  ChatSessionSummary,
  DocumentItem,
  SourceCitation,
  UsageSummary,
} from '../types';
import type { ActiveCitationState } from './SourcePanel';

interface ChatViewProps {
  documents: DocumentItem[];
  loadingDocuments: boolean;
  selectedDocumentId: string;
  searchAll: boolean;
  activeSessionId: string | null;
  activeCitation: ActiveCitationState | null;
  draftPrompt: string | null;
  usage?: UsageSummary | null;
  onUsageUpdated?: (usage?: UsageSummary) => void;
  onConsumeDraftPrompt: () => void;
  onSelectDocument: (docId: string) => void;
  onToggleSearchAll: (searchAll: boolean) => void;
  onOpenSummary: () => void;
  onSelectSession: (sessionId: string | null) => void;
  onOpenCitation: (citation: ActiveCitationState) => void;
  onOpenUploadModal: () => void;
  onNotify: (toast: {
    type: 'success' | 'error' | 'info';
    title: string;
    description?: string;
  }) => void;
}

const STARTER_QUESTIONS = [
  'Summarize the key concepts and main takeaways in this document.',
  'List the most important terms and definitions with page references.',
  'What are the core steps, methods, or arguments presented here?',
  'Which topics in this material are most likely to appear on an exam?',
];

const MULTI_DOC_STARTER_QUESTIONS = [
  'Compare the main concepts across all of my uploaded documents.',
  'Which document explains the core definitions most clearly, and on which pages?',
  'Summarize the key takeaways across all study materials.',
  'How do the topics in my uploaded files connect to one another?',
];

const ALL_DOCUMENTS_CHAT_ID = 'all_documents';

export function ChatView({
  documents,
  loadingDocuments,
  selectedDocumentId,
  searchAll,
  activeSessionId,
  activeCitation,
  draftPrompt,
  usage,
  onUsageUpdated,
  onConsumeDraftPrompt,
  onSelectDocument,
  onToggleSearchAll,
  onOpenSummary,
  onSelectSession,
  onOpenCitation,
  onOpenUploadModal,
  onNotify,
}: ChatViewProps) {
  const [sessions, setSessions] = useState<ChatSessionSummary[]>([]);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [loadingSession, setLoadingSession] = useState(false);
  const [question, setQuestion] = useState('');
  const [streaming, setStreaming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copiedMsgId, setCopiedMsgId] = useState<string | null>(null);
  const [threadsOpen, setThreadsOpen] = useState(false);

  const messagesEndRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const dropdownRef = useRef<HTMLDivElement>(null);
  const skipFirestoreHydrateRef = useRef(false);
  const justCreatedSessionIdRef = useRef<string | null>(null);

  const effectiveChatScopeId = searchAll ? ALL_DOCUMENTS_CHAT_ID : selectedDocumentId;

  const loadSessions = async () => {
    try {
      const list = await fetchChatSessions();
      setSessions(list);
    } catch {
      // Non-blocking
    }
  };

  useEffect(() => {
    void loadSessions();
  }, []);

  useEffect(() => {
    skipFirestoreHydrateRef.current = false;
  }, [effectiveChatScopeId]);

  useEffect(() => {
    if (draftPrompt) {
      setQuestion(draftPrompt);
      onConsumeDraftPrompt();
      setTimeout(() => inputRef.current?.focus(), 20);
    }
  }, [draftPrompt, onConsumeDraftPrompt]);

  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (dropdownRef.current && !dropdownRef.current.contains(e.target as Node)) {
        setThreadsOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  useEffect(() => {
    if (!activeSessionId) {
      if (!effectiveChatScopeId || skipFirestoreHydrateRef.current) {
        setMessages([]);
        return;
      }

      let cancelled = false;
      setLoadingSession(true);
      setError(null);

      loadDocumentChatFromFirestore(effectiveChatScopeId)
        .then((res) => {
          if (cancelled) return;
          setMessages(res.messages);
        })
        .catch(() => {
          if (!cancelled) {
            setMessages([]);
          }
        })
        .finally(() => {
          if (!cancelled) setLoadingSession(false);
        });

      return () => {
        cancelled = true;
      };
    }

    if (justCreatedSessionIdRef.current === activeSessionId) {
      justCreatedSessionIdRef.current = null;
      return;
    }

    let cancelled = false;
    setLoadingSession(true);
    setError(null);

    fetchChatSessionDetail(activeSessionId)
      .then((res) => {
        if (cancelled) return;
        setMessages(res.messages);
        if (res.session.search_all === 1 || res.session.document_id === ALL_DOCUMENTS_CHAT_ID) {
          if (!searchAll) onToggleSearchAll(true);
        } else if (res.session.document_id !== selectedDocumentId) {
          onSelectDocument(res.session.document_id);
        }
      })
      .catch((err) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : 'Failed to load chat session.');
      })
      .finally(() => {
        if (!cancelled) setLoadingSession(false);
      });

    return () => {
      cancelled = true;
    };
  }, [activeSessionId, effectiveChatScopeId]);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, streaming]);

  const activeDoc = documents.find((d) => d.id === selectedDocumentId);
  const docSessions = sessions.filter((s) =>
    searchAll
      ? s.search_all === 1 || s.document_id === ALL_DOCUMENTS_CHAT_ID
      : s.document_id === selectedDocumentId && s.search_all !== 1
  );

  const handleStartNewChat = () => {
    skipFirestoreHydrateRef.current = true;
    onSelectSession(null);
    setMessages([]);
    setError(null);
    setThreadsOpen(false);
  };

  const sendQuestion = async (rawQuestion: string) => {
    const trimmed = rawQuestion.trim();
    if (!trimmed || (!searchAll && !selectedDocumentId) || streaming) return;

    const historySnapshot = messages
      .filter((m) => m.content.trim().length > 0)
      .slice(-6)
      .map((m) => ({ role: m.role, content: m.content }));

    const priorCount = messages.length;
    setError(null);
    setQuestion('');
    setStreaming(true);

    const tempUserMsg: ChatMessage = {
      id: `user-${Date.now()}`,
      role: 'user',
      content: trimmed,
      created_at: new Date().toISOString(),
    };
    const tempAssistantId = `assistant-${Date.now()}`;
    const tempAssistantMsg: ChatMessage = {
      id: tempAssistantId,
      role: 'assistant',
      content: '',
      sources: [],
      created_at: new Date().toISOString(),
    };

    setMessages((prev) => [...prev, tempUserMsg, tempAssistantMsg]);

    let resolvedSessionId = activeSessionId;
    let resolvedUserMsgId = tempUserMsg.id;
    let resolvedSources: SourceCitation[] = [];
    let accumulatedAnswer = '';
    let donePayload: {
      sessionId: string;
      userMessageId?: string;
      messageId: string;
      sources: SourceCitation[];
      usage?: UsageSummary;
    } | null = null;

    try {
      await streamChatQuestion({
        documentId: searchAll ? ALL_DOCUMENTS_CHAT_ID : selectedDocumentId,
        searchAll,
        sessionId: activeSessionId,
        question: trimmed,
        history: historySnapshot,
        onMeta: (meta) => {
          resolvedSessionId = meta.sessionId;
          if (meta.userMessageId) resolvedUserMsgId = meta.userMessageId;
          resolvedSources = meta.sources;
          setMessages((prev) =>
            prev.map((m) =>
              m.id === tempAssistantId ? { ...m, sources: meta.sources } : m
            )
          );
        },
        onDelta: (deltaText) => {
          accumulatedAnswer += deltaText;
          setMessages((prev) =>
            prev.map((m) =>
              m.id === tempAssistantId
                ? { ...m, content: m.content + deltaText }
                : m
            )
          );
        },
        onDone: (payload) => {
          donePayload = payload;
          resolvedSessionId = payload.sessionId;
          if (payload.userMessageId) resolvedUserMsgId = payload.userMessageId;
          setMessages((prev) =>
            prev.map((m) =>
              m.id === tempUserMsg.id && payload.userMessageId
                ? { ...m, id: payload.userMessageId }
                : m.id === tempAssistantId
                  ? {
                      ...m,
                      id: payload.messageId,
                      sources: payload.sources ?? resolvedSources,
                    }
                  : m
            )
          );
        },
      });

      if (resolvedSessionId && resolvedSessionId !== activeSessionId) {
        justCreatedSessionIdRef.current = resolvedSessionId;
        onSelectSession(resolvedSessionId);
      }

      if (donePayload && resolvedSessionId) {
        const finalPayload = donePayload as {
          sessionId: string;
          userMessageId?: string;
          messageId: string;
          sources: SourceCitation[];
          usage?: UsageSummary;
        };
        onUsageUpdated?.(finalPayload.usage);
        void saveDocumentChatTurnToFirestore({
          documentId: searchAll ? ALL_DOCUMENTS_CHAT_ID : selectedDocumentId,
          documentTitle: searchAll
            ? 'All Documents'
            : activeDoc?.title || 'Study Document',
          activeSessionId: resolvedSessionId,
          userMessage: {
            id: resolvedUserMsgId,
            content: trimmed,
          },
          assistantMessage: {
            id: finalPayload.messageId,
            content: accumulatedAnswer,
            sources: finalPayload.sources ?? resolvedSources,
          },
          totalMessageCount: priorCount + 2,
        }).catch(() => {
          // Non-blocking; session already persisted on backend
        });
      } else {
        onUsageUpdated?.();
      }

      await loadSessions();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to stream answer.';
      setError(msg);
      setMessages((prev) =>
        prev.filter((m) => m.id !== tempAssistantId || m.content.length > 0)
      );
      onUsageUpdated?.();
      onNotify({ type: 'error', title: 'Could not generate answer', description: msg });
    } finally {
      setStreaming(false);
    }
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    void sendQuestion(question);
  };

  const handleCopyMessage = async (msg: ChatMessage) => {
    try {
      await navigator.clipboard.writeText(msg.content);
      setCopiedMsgId(msg.id);
      onNotify({ type: 'success', title: 'Copied answer to clipboard' });
      setTimeout(() => {
        setCopiedMsgId((prev) => (prev === msg.id ? null : prev));
      }, 2000);
    } catch {
      onNotify({
        type: 'error',
        title: 'Copy failed',
        description: 'Browser clipboard access was blocked.',
      });
    }
  };

  const handleRegenerate = (assistantIdx: number) => {
    if (streaming) return;
    for (let i = assistantIdx - 1; i >= 0; i -= 1) {
      if (messages[i]?.role === 'user') {
        void sendQuestion(messages[i].content);
        return;
      }
    }
  };

  const handleCitationClick = (
    messageId: string,
    pageNumber: number,
    msgSources: SourceCitation[],
    sourceDocumentId?: string,
    sourceDocumentTitle?: string
  ) => {
    const matchedDocFromList = sourceDocumentId
      ? documents.find((d) => d.id === sourceDocumentId)
      : undefined;
    const docId = sourceDocumentId || activeDoc?.id || selectedDocumentId;
    if (!docId) return;

    const docTitle =
      sourceDocumentTitle || matchedDocFromList?.title || activeDoc?.title || 'Study Document';

    const scopedSources = msgSources.filter(
      (s) => !s.documentId || s.documentId === docId
    );
    const hasExactPage = scopedSources.some((s) => s.pageNumber === pageNumber);
    const effectiveSources = hasExactPage
      ? scopedSources
      : [
          ...scopedSources,
          {
            pageNumber,
            score: 0,
            excerpt: `Cited on Page ${pageNumber} of "${docTitle}". No additional excerpt chunk was attached for this page in this response.`,
            documentId: docId,
            documentTitle: docTitle,
          },
        ];

    onOpenCitation({
      messageId,
      documentId: docId,
      documentTitle: docTitle,
      selectedPage: pageNumber,
      sources: effectiveSources,
    });
  };

  const renderMessageContent = (
    messageId: string,
    content: string,
    msgSources: SourceCitation[]
  ): ReactNode => {
    const pattern = /(Page\s+\d+)/gi;
    const parts = content.split(pattern);

    return parts.map((part, idx) => {
      const match = /^Page\s+(\d+)$/i.exec(part);
      if (match) {
        const pageNum = Number(match[1]);
        const prevText = idx > 0 ? parts[idx - 1].toLowerCase() : '';
        const matchingSources = msgSources.filter((s) => s.pageNumber === pageNum);
        let resolvedSource = matchingSources[0];
        if (matchingSources.length > 1) {
          const byName = matchingSources.find((s) => {
            const fname = (s.filename || '').toLowerCase();
            const dtitle = (s.documentTitle || '').toLowerCase();
            return (
              (fname && prevText.includes(fname.replace(/\.(pdf|docx|txt)$/i, ''))) ||
              (dtitle && prevText.includes(dtitle))
            );
          });
          if (byName) resolvedSource = byName;
        }

        const targetDocId =
          resolvedSource?.documentId ||
          (searchAll ? documents[0]?.id : activeDoc?.id || selectedDocumentId);
        const targetDocTitle =
          resolvedSource?.documentTitle ||
          documents.find((d) => d.id === targetDocId)?.title ||
          activeDoc?.title ||
          'Study Document';

        const isSelected =
          activeCitation?.messageId === messageId &&
          activeCitation?.selectedPage === pageNum &&
          activeCitation?.documentId === targetDocId;

        return (
          <button
            key={idx}
            type="button"
            onClick={() =>
              handleCitationClick(
                messageId,
                pageNum,
                msgSources,
                targetDocId,
                targetDocTitle
              )
            }
            className={`inline-flex items-center gap-1 mx-0.5 rounded-md px-1.5 py-0.5 text-xs font-medium tabular-nums align-baseline transition-colors cursor-pointer ${
              isSelected
                ? 'bg-indigo-600 text-white shadow-xs'
                : 'bg-indigo-50 dark:bg-indigo-950/70 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800/80 hover:bg-indigo-100 dark:hover:bg-indigo-900/70'
            }`}
          >
            Page {pageNum}
          </button>
        );
      }
      return <span key={idx}>{part}</span>;
    });
  };

  if (loadingDocuments && documents.length === 0) {
    return (
      <div className="h-full flex flex-col p-6 space-y-4 animate-pulse">
        <div className="h-10 w-64 rounded-lg bg-slate-200 dark:bg-slate-800" />
        <div className="flex-1 space-y-4 pt-4">
          <div className="ml-auto h-12 w-2/3 max-w-md rounded-2xl bg-indigo-100 dark:bg-indigo-950/50" />
          <div className="h-28 w-4/5 max-w-xl rounded-2xl bg-slate-200 dark:bg-slate-800" />
          <div className="ml-auto h-10 w-1/2 max-w-sm rounded-2xl bg-indigo-100 dark:bg-indigo-950/50" />
        </div>
      </div>
    );
  }

  if (documents.length === 0) {
    return (
      <div className="h-full flex items-center justify-center p-6">
        <div className="w-full max-w-md rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-6 py-12 text-center shadow-sm">
          <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-xl bg-indigo-50 dark:bg-indigo-950/60 text-indigo-600 dark:text-indigo-400">
            <FileText className="h-6 w-6" />
          </div>
          <h2 className="mt-4 font-display text-lg font-semibold text-slate-900 dark:text-slate-100">
            Upload your first document
          </h2>
          <p className="mt-1.5 text-sm text-slate-500 dark:text-slate-400 leading-relaxed">
            StudyMate AI answers questions from your study materials with clickable page citations you can inspect side by side.
          </p>
          <button
            type="button"
            onClick={onOpenUploadModal}
            className="mt-5 inline-flex items-center gap-2 rounded-lg bg-indigo-600 px-4 py-2.5 text-sm font-medium text-white shadow-xs hover:bg-indigo-700 transition-colors cursor-pointer whitespace-nowrap"
          >
            <UploadCloud className="h-4 w-4" />
            <span>New document</span>
          </button>
        </div>
      </div>
    );
  }

  const starterList = searchAll ? MULTI_DOC_STARTER_QUESTIONS : STARTER_QUESTIONS;

  return (
    <div className="h-full flex flex-col min-h-0">
      {/* Compact Document & Thread Header */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-4 sm:px-6 py-3 shrink-0">
        <div className="min-w-0">
          <div className="flex items-center gap-2 min-w-0">
            <h2 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100 truncate">
              {searchAll
                ? `All Documents (${documents.length})`
                : activeDoc
                  ? activeDoc.title
                  : 'Select a document'}
            </h2>
          </div>
          <p className="text-xs text-slate-500 dark:text-slate-400 tabular-nums">
            {searchAll
              ? 'Searching across all uploaded study materials · Click citations to jump to source'
              : activeDoc
                ? `${activeDoc.page_count} pages · Click any Page chip to view source`
                : 'Select a document from the sidebar'}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0" ref={dropdownRef}>
          <button
            type="button"
            disabled={streaming || documents.length === 0}
            onClick={() => onToggleSearchAll(!searchAll)}
            aria-pressed={searchAll}
            title="Search across all uploaded documents"
            className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors cursor-pointer whitespace-nowrap disabled:opacity-50 ${
              searchAll
                ? 'border-indigo-600 bg-indigo-600 text-white shadow-xs'
                : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:border-indigo-300 dark:hover:border-indigo-700 hover:text-indigo-700 dark:hover:text-indigo-300'
            }`}
          >
            <Layers className="h-3.5 w-3.5" />
            <span>Search all documents</span>
          </button>

          {!searchAll && activeDoc && (
            <button
              type="button"
              onClick={onOpenSummary}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 hover:border-indigo-300 dark:hover:border-indigo-700 hover:text-indigo-700 dark:hover:text-indigo-300 transition-colors cursor-pointer whitespace-nowrap"
            >
              <Sparkles className="h-3.5 w-3.5 text-indigo-600 dark:text-indigo-400" />
              <span>Summary</span>
            </button>
          )}

          {docSessions.length > 0 && (
            <div className="relative">
              <button
                type="button"
                onClick={() => setThreadsOpen((prev) => !prev)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors cursor-pointer whitespace-nowrap"
              >
                <History className="h-3.5 w-3.5 text-slate-400" />
                <span className="hidden sm:inline">Threads</span>
                <span className="font-mono text-[11px] text-slate-400 tabular-nums">
                  ({docSessions.length})
                </span>
              </button>

              {threadsOpen && (
                <div className="absolute right-0 mt-1.5 w-72 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 shadow-lg py-1.5 z-30 max-h-72 overflow-y-auto">
                  <div className="px-3 py-1.5 text-[11px] font-medium text-slate-400 dark:text-slate-500">
                    {searchAll ? 'Recent multi-document chats' : 'Recent chats for this document'}
                  </div>
                  {docSessions.map((s) => (
                    <button
                      key={s.id}
                      type="button"
                      onClick={() => {
                        onSelectSession(s.id);
                        setThreadsOpen(false);
                      }}
                      className={`w-full text-left px-3 py-2 text-xs transition-colors cursor-pointer ${
                        activeSessionId === s.id
                          ? 'bg-indigo-50 dark:bg-indigo-950/60 text-indigo-700 dark:text-indigo-300 font-medium'
                          : 'text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800/70'
                      }`}
                    >
                      <div className="truncate">{s.title}</div>
                      <div className="mt-0.5 text-[11px] text-slate-400 dark:text-slate-500 tabular-nums">
                        {s.message_count} messages
                      </div>
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          <button
            type="button"
            onClick={handleStartNewChat}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 hover:border-indigo-300 dark:hover:border-indigo-700 hover:text-indigo-700 dark:hover:text-indigo-300 transition-colors cursor-pointer whitespace-nowrap"
          >
            <Plus className="h-3.5 w-3.5" />
            <span>New chat</span>
          </button>
        </div>
      </div>

      {error && (
        <div
          role="alert"
          className="mx-4 sm:mx-6 mt-4 flex items-start gap-2.5 rounded-xl border border-red-200 dark:border-red-900/60 bg-red-50 dark:bg-red-950/40 px-4 py-2.5 text-xs text-red-800 dark:text-red-200 shrink-0"
        >
          <AlertCircle className="h-4 w-4 text-red-600 dark:text-red-400 mt-0.5 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {/* Chat Thread */}
      <div className="flex-1 overflow-y-auto px-4 sm:px-6 py-6 space-y-6">
        {loadingSession ? (
          <div className="max-w-3xl mx-auto space-y-5 animate-pulse">
            <div className="flex justify-end">
              <div className="h-11 w-64 rounded-2xl bg-indigo-100 dark:bg-indigo-950/50" />
            </div>
            <div className="flex justify-start">
              <div className="h-32 w-full max-w-xl rounded-2xl bg-slate-200/80 dark:bg-slate-800" />
            </div>
            <div className="flex justify-end">
              <div className="h-10 w-48 rounded-2xl bg-indigo-100 dark:bg-indigo-950/50" />
            </div>
            <div className="flex justify-start">
              <div className="h-24 w-4/5 max-w-lg rounded-2xl bg-slate-200/80 dark:bg-slate-800" />
            </div>
          </div>
        ) : messages.length === 0 ? (
          <div className="max-w-2xl mx-auto py-8 sm:py-12">
            <div className="text-center">
              <div className="mx-auto flex h-11 w-11 items-center justify-center rounded-xl bg-indigo-50 dark:bg-indigo-950/60 text-indigo-600 dark:text-indigo-400">
                <MessageSquare className="h-5 w-5" />
              </div>
              <h3 className="mt-4 font-display text-base font-semibold text-slate-900 dark:text-slate-100">
                {searchAll
                  ? `Search across all ${documents.length} documents`
                  : `Ask anything about ${activeDoc?.title}`}
              </h3>
              <p className="mt-1.5 text-xs text-slate-500 dark:text-slate-400 max-w-md mx-auto leading-relaxed">
                {searchAll
                  ? 'Answers combine relevant passages across all of your study documents, citing the exact file name and page number.'
                  : 'Every answer is grounded in your document passages with clickable page citations that open in the source panel.'}
              </p>
            </div>

            <div className="mt-7 grid grid-cols-1 sm:grid-cols-2 gap-3">
              {starterList.map((starter) => (
                <button
                  key={starter}
                  type="button"
                  disabled={streaming || (!searchAll && !selectedDocumentId)}
                  onClick={() => void sendQuestion(starter)}
                  className="group text-left rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 shadow-xs hover:border-indigo-300 dark:hover:border-indigo-700 hover:shadow-sm transition-all cursor-pointer disabled:opacity-50"
                >
                  <div className="flex items-start gap-2.5">
                    <Sparkles className="h-4 w-4 text-indigo-600 dark:text-indigo-400 mt-0.5 shrink-0" />
                    <span className="text-xs font-medium text-slate-700 dark:text-slate-200 group-hover:text-indigo-700 dark:group-hover:text-indigo-300 leading-relaxed">
                      {starter}
                    </span>
                  </div>
                </button>
              ))}
            </div>
          </div>
        ) : (
          <div className="max-w-3xl mx-auto space-y-6">
            {messages.map((msg, idx) => {
              // Deduplicate citations by (documentId, pageNumber) preserving file metadata
              const uniqueCitationMap = new Map<
                string,
                {
                  documentId: string;
                  documentTitle: string;
                  filename?: string;
                  pageNumber: number;
                }
              >();
              for (const src of msg.sources ?? []) {
                const cDocId = src.documentId || activeDoc?.id || selectedDocumentId;
                const matchedDoc = documents.find((d) => d.id === cDocId);
                const cTitle = src.documentTitle || matchedDoc?.title || activeDoc?.title || 'Document';
                const cFilename = src.filename || matchedDoc?.filename;
                const key = `${cDocId}:${src.pageNumber}`;
                if (!uniqueCitationMap.has(key)) {
                  uniqueCitationMap.set(key, {
                    documentId: cDocId,
                    documentTitle: cTitle,
                    filename: cFilename,
                    pageNumber: src.pageNumber,
                  });
                }
              }
              const uniqueCitations = Array.from(uniqueCitationMap.values());
              const hasMultiDocSources =
                searchAll ||
                new Set(uniqueCitations.map((c) => c.documentId)).size > 1;

              const isUser = msg.role === 'user';
              const isStreamingPlaceholder =
                !isUser && streaming && idx === messages.length - 1 && !msg.content;

              return (
                <div
                  key={msg.id}
                  className={`flex flex-col ${isUser ? 'items-end' : 'items-start'}`}
                >
                  <div
                    className={`max-w-[90%] sm:max-w-[82%] rounded-2xl px-4 py-3 text-sm leading-relaxed whitespace-pre-wrap ${
                      isUser
                        ? 'rounded-tr-sm bg-indigo-600 text-white shadow-xs'
                        : 'rounded-tl-sm bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-800 dark:text-slate-100 shadow-xs'
                    }`}
                  >
                    {isStreamingPlaceholder ? (
                      <span className="inline-flex items-center gap-2 text-xs text-slate-500 dark:text-slate-400">
                        <Loader2 className="h-3.5 w-3.5 animate-spin text-indigo-600 dark:text-indigo-400" />
                        <span>
                          {searchAll
                            ? 'Searching across all documents...'
                            : 'Reading document passages...'}
                        </span>
                      </span>
                    ) : isUser ? (
                      msg.content
                    ) : (
                      renderMessageContent(msg.id, msg.content, msg.sources ?? [])
                    )}
                  </div>

                  {/* AI message actions & clickable citation chips */}
                  {!isUser && msg.content.length > 0 && (
                    <div className="mt-2.5 flex flex-wrap items-center gap-2 max-w-[90%] sm:max-w-[82%]">
                      {uniqueCitations.map((cit) => {
                        const isSelected =
                          activeCitation?.messageId === msg.id &&
                          activeCitation?.selectedPage === cit.pageNumber &&
                          activeCitation?.documentId === cit.documentId;

                        const chipLabel =
                          hasMultiDocSources && (cit.filename || cit.documentTitle)
                            ? `${cit.filename || cit.documentTitle} · Page ${cit.pageNumber}`
                            : `Page ${cit.pageNumber}`;

                        return (
                          <button
                            key={`${cit.documentId}:${cit.pageNumber}`}
                            type="button"
                            onClick={() =>
                              handleCitationClick(
                                msg.id,
                                cit.pageNumber,
                                msg.sources ?? [],
                                cit.documentId,
                                cit.documentTitle
                              )
                            }
                            className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs font-medium tabular-nums transition-colors cursor-pointer whitespace-nowrap max-w-full ${
                              isSelected
                                ? 'bg-indigo-600 text-white shadow-xs'
                                : 'border border-indigo-200 dark:border-indigo-800/80 bg-indigo-50/80 dark:bg-indigo-950/60 text-indigo-700 dark:text-indigo-300 hover:bg-indigo-100 dark:hover:bg-indigo-900/70'
                            }`}
                          >
                            <BookOpen className="h-3 w-3 shrink-0" />
                            <span className="truncate max-w-[220px]">{chipLabel}</span>
                          </button>
                        );
                      })}

                      <div className="flex items-center gap-1 ml-auto">
                        <button
                          type="button"
                          onClick={() => void handleCopyMessage(msg)}
                          title="Copy answer"
                          aria-label="Copy answer"
                          className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-xs font-medium text-slate-500 dark:text-slate-400 hover:bg-slate-200/70 dark:hover:bg-slate-800 hover:text-slate-800 dark:hover:text-slate-200 transition-colors cursor-pointer"
                        >
                          {copiedMsgId === msg.id ? (
                            <>
                              <Check className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
                              <span className="text-emerald-600 dark:text-emerald-400">
                                Copied
                              </span>
                            </>
                          ) : (
                            <>
                              <Copy className="h-3.5 w-3.5" />
                              <span>Copy</span>
                            </>
                          )}
                        </button>

                        <button
                          type="button"
                          disabled={streaming}
                          onClick={() => handleRegenerate(idx)}
                          title="Regenerate answer"
                          aria-label="Regenerate answer"
                          className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-xs font-medium text-slate-500 dark:text-slate-400 hover:bg-slate-200/70 dark:hover:bg-slate-800 hover:text-slate-800 dark:hover:text-slate-200 disabled:opacity-40 transition-colors cursor-pointer"
                        >
                          <RotateCw className="h-3.5 w-3.5" />
                          <span>Regenerate</span>
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
            <div ref={messagesEndRef} />
          </div>
        )}
      </div>

      {/* Bottom Message Box */}
      <div className="border-t border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-4 sm:px-6 py-3.5 shrink-0">
        <form
          onSubmit={handleSubmit}
          className="max-w-3xl mx-auto flex items-center gap-2.5"
        >
          <input
            ref={inputRef}
            type="text"
            value={question}
            onChange={(e) => setQuestion(e.target.value)}
            disabled={streaming || (!searchAll && !selectedDocumentId)}
            placeholder={
              searchAll
                ? 'Ask across all uploaded documents...'
                : selectedDocumentId
                  ? 'Ask a question about this document...'
                  : 'Select a document first'
            }
            className="flex-1 rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-4 py-2.5 text-sm text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:border-indigo-600 dark:focus:border-indigo-500 focus:bg-white dark:focus:bg-slate-900 focus:outline-none focus:ring-2 focus:ring-indigo-600/20 disabled:opacity-60"
          />
          <button
            type="submit"
            disabled={
              streaming || !question.trim() || (!searchAll && !selectedDocumentId)
            }
            className="inline-flex items-center justify-center gap-2 rounded-xl bg-indigo-600 px-4 py-2.5 text-sm font-medium text-white shadow-xs hover:bg-indigo-700 disabled:opacity-50 transition-colors cursor-pointer whitespace-nowrap shrink-0"
          >
            {streaming ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <Send className="h-4 w-4" />
            )}
            <span className="hidden sm:inline">Send</span>
          </button>
        </form>
        {usage && (
          <div className="max-w-3xl mx-auto mt-1.5 flex items-center justify-between text-[11px] text-slate-400 dark:text-slate-500 tabular-nums">
            <span>Remembers the last 6 messages per conversation</span>
            <span>
              Questions: {usage.questions.used}/{usage.questions.limit} this hour
            </span>
          </div>
        )}
      </div>
    </div>
  );
}
