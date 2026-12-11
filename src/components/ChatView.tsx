import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import {
  AlertCircle,
  BookOpen,
  Check,
  Copy,
  FileText,
  History,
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
  activeSessionId: string | null;
  activeCitation: ActiveCitationState | null;
  draftPrompt: string | null;
  usage?: UsageSummary | null;
  onUsageUpdated?: (usage?: UsageSummary) => void;
  onConsumeDraftPrompt: () => void;
  onSelectDocument: (docId: string) => void;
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
  'Which topics in this PDF are most likely to appear on an exam?',
];

export function ChatView({
  documents,
  loadingDocuments,
  selectedDocumentId,
  activeSessionId,
  activeCitation,
  draftPrompt,
  usage,
  onUsageUpdated,
  onConsumeDraftPrompt,
  onSelectDocument,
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
  }, [selectedDocumentId]);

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
      if (!selectedDocumentId || skipFirestoreHydrateRef.current) {
        setMessages([]);
        return;
      }

      let cancelled = false;
      setLoadingSession(true);
      setError(null);

      loadDocumentChatFromFirestore(selectedDocumentId)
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
        if (res.session.document_id !== selectedDocumentId) {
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
  }, [activeSessionId, selectedDocumentId]);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, streaming]);

  const activeDoc = documents.find((d) => d.id === selectedDocumentId);
  const docSessions = sessions.filter((s) => s.document_id === selectedDocumentId);

  const handleStartNewChat = () => {
    skipFirestoreHydrateRef.current = true;
    onSelectSession(null);
    setMessages([]);
    setError(null);
    setThreadsOpen(false);
  };

  const sendQuestion = async (rawQuestion: string) => {
    const trimmed = rawQuestion.trim();
    if (!trimmed || !selectedDocumentId || streaming) return;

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
        documentId: selectedDocumentId,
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
          documentId: selectedDocumentId,
          documentTitle: activeDoc?.title || 'Study Document',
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
          // Non-blocking; SQLite session already persisted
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
    msgSources: SourceCitation[]
  ) => {
    const docId = activeDoc?.id || selectedDocumentId;
    const docTitle = activeDoc?.title || 'Study Document';
    const hasExactPage = msgSources.some((s) => s.pageNumber === pageNumber);
    const effectiveSources = hasExactPage
      ? msgSources
      : [
          ...msgSources,
          {
            pageNumber,
            score: 0,
            excerpt: `Cited on Page ${pageNumber} of "${docTitle}". No additional excerpt chunk was attached for this page in this response.`,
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
        const isSelected =
          activeCitation?.messageId === messageId &&
          activeCitation?.selectedPage === pageNum &&
          activeCitation?.documentId === (activeDoc?.id || selectedDocumentId);
        return (
          <button
            key={idx}
            type="button"
            onClick={() => handleCitationClick(messageId, pageNum, msgSources)}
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
            Upload your first PDF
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

  return (
    <div className="h-full flex flex-col min-h-0">
      {/* Compact Document & Thread Header */}
      <div className="flex items-center justify-between gap-3 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-4 sm:px-6 py-3 shrink-0">
        <div className="min-w-0">
          <div className="flex items-center gap-2 min-w-0">
            <h2 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100 truncate">
              {activeDoc ? activeDoc.title : 'Select a document'}
            </h2>
          </div>
          <p className="text-xs text-slate-500 dark:text-slate-400 tabular-nums">
            {activeDoc
              ? `${activeDoc.page_count} pages · Click any Page chip to view source`
              : 'Select a PDF from the sidebar'}
          </p>
        </div>

        <div className="flex items-center gap-2 shrink-0" ref={dropdownRef}>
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
                    Recent chats for this PDF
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
                Ask anything about {activeDoc?.title}
              </h3>
              <p className="mt-1.5 text-xs text-slate-500 dark:text-slate-400 max-w-md mx-auto leading-relaxed">
                Every answer is grounded in your PDF passages with clickable page citations that open in the source panel.
              </p>
            </div>

            <div className="mt-7 grid grid-cols-1 sm:grid-cols-2 gap-3">
              {STARTER_QUESTIONS.map((starter) => (
                <button
                  key={starter}
                  type="button"
                  disabled={streaming || !selectedDocumentId}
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
              const uniquePages = Array.from(
                new Set((msg.sources ?? []).map((s) => s.pageNumber))
              ).sort((a, b) => a - b);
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
                        <span>Reading PDF passages...</span>
                      </span>
                    ) : isUser ? (
                      msg.content
                    ) : (
                      renderMessageContent(msg.id, msg.content, msg.sources ?? [])
                    )}
                  </div>

                  {/* AI message actions & clickable Page N citation chips */}
                  {!isUser && msg.content.length > 0 && (
                    <div className="mt-2.5 flex flex-wrap items-center gap-2 max-w-[90%] sm:max-w-[82%]">
                      {uniquePages.map((page) => {
                        const isSelected =
                          activeCitation?.messageId === msg.id &&
                          activeCitation?.selectedPage === page &&
                          activeCitation?.documentId ===
                            (activeDoc?.id || selectedDocumentId);

                        return (
                          <button
                            key={page}
                            type="button"
                            onClick={() =>
                              handleCitationClick(msg.id, page, msg.sources ?? [])
                            }
                            className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs font-medium tabular-nums transition-colors cursor-pointer whitespace-nowrap ${
                              isSelected
                                ? 'bg-indigo-600 text-white shadow-xs'
                                : 'border border-indigo-200 dark:border-indigo-800/80 bg-indigo-50/80 dark:bg-indigo-950/60 text-indigo-700 dark:text-indigo-300 hover:bg-indigo-100 dark:hover:bg-indigo-900/70'
                            }`}
                          >
                            <BookOpen className="h-3 w-3 shrink-0" />
                            <span>Page {page}</span>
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
            disabled={streaming || !selectedDocumentId}
            placeholder={
              selectedDocumentId
                ? 'Ask a question about this document...'
                : 'Select a document first'
            }
            className="flex-1 rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-4 py-2.5 text-sm text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:border-indigo-600 dark:focus:border-indigo-500 focus:bg-white dark:focus:bg-slate-900 focus:outline-none focus:ring-2 focus:ring-indigo-600/20 disabled:opacity-60"
          />
          <button
            type="submit"
            disabled={streaming || !question.trim() || !selectedDocumentId}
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
