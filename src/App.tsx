import { useCallback, useEffect, useState } from 'react';
import { onAuthStateChanged } from 'firebase/auth';
import {
  BookOpen,
  FileText,
  HelpCircle,
  History,
  Layers,
  Loader2,
  Mail,
  Menu,
  MessageSquare,
  Plus,
  RefreshCw,
  Settings,
  Trash2,
  X,
} from 'lucide-react';
import { deleteDocument, fetchDocuments, fetchUsage, setAuthToken } from './api';
import { AuthScreen } from './components/AuthScreen';
import { ChatView } from './components/ChatView';
import { FlashcardsView } from './components/FlashcardsView';
import { HistoryView } from './components/HistoryView';
import { QuizzesView } from './components/QuizzesView';
import { SettingsView } from './components/SettingsView';
import { SourcePanel, type ActiveCitationState } from './components/SourcePanel';
import { SummaryModal } from './components/SummaryModal';
import { ToastContainer } from './components/ToastContainer';
import { UploadModal } from './components/UploadModal';
import {
  auth,
  deleteDocumentChatFromFirestore,
  deleteDocumentFlashcardsFromFirestore,
  deleteDocumentSummaryFromFirestore,
  loadThemePreference,
  refreshCurrentUser,
  resendVerificationEmail,
  saveThemePreference,
  signOutUser,
  syncUserProfileToFirestore,
} from './firebase';
import type {
  DocumentItem,
  NavTab,
  QuizItem,
  ToastMessage,
  UsageSummary,
  User,
} from './types';
import { deletePdfFile } from './utils/pdfStorage';

const NAV_ITEMS: Array<{
  id: NavTab;
  label: string;
  icon: typeof MessageSquare;
}> = [
  { id: 'chat', label: 'Chat', icon: MessageSquare },
  { id: 'quizzes', label: 'Quizzes', icon: HelpCircle },
  { id: 'flashcards', label: 'Flashcards', icon: Layers },
  { id: 'history', label: 'History', icon: History },
];

export default function App() {
  const [user, setUser] = useState<User | null>(null);
  const [checkingAuth, setCheckingAuth] = useState(true);
  const [darkMode, setDarkMode] = useState<boolean>(() => loadThemePreference());
  const [activeTab, setActiveTab] = useState<NavTab>('chat');
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [uploadModalOpen, setUploadModalOpen] = useState(false);

  const [verificationNotice, setVerificationNotice] = useState<string | null>(null);
  const [checkingVerification, setCheckingVerification] = useState(false);

  const [documents, setDocuments] = useState<DocumentItem[]>([]);
  const [loadingDocs, setLoadingDocs] = useState(false);
  const [selectedDocumentId, setSelectedDocumentId] = useState<string>('');
  const [confirmDeleteDocId, setConfirmDeleteDocId] = useState<string | null>(null);
  const [deletingDocId, setDeletingDocId] = useState<string | null>(null);

  const [activeChatSessionId, setActiveChatSessionId] = useState<string | null>(null);
  const [searchAllDocs, setSearchAllDocs] = useState(false);
  const [summaryModalOpen, setSummaryModalOpen] = useState(false);
  const [activeCitation, setActiveCitation] = useState<ActiveCitationState | null>(null);
  const [mobileChatPane, setMobileChatPane] = useState<'chat' | 'source'>('chat');
  const [draftPrompt, setDraftPrompt] = useState<string | null>(null);

  const [reviewQuiz, setReviewQuiz] = useState<QuizItem | null>(null);
  const [usage, setUsage] = useState<UsageSummary | null>(null);
  const [toasts, setToasts] = useState<ToastMessage[]>([]);

  const applyThemeClass = useCallback((isDark: boolean) => {
    if (isDark) {
      document.documentElement.classList.add('dark');
    } else {
      document.documentElement.classList.remove('dark');
    }
  }, []);

  useEffect(() => {
    applyThemeClass(darkMode);
  }, [darkMode, applyThemeClass]);

  const addToast = useCallback(
    (toast: Omit<ToastMessage, 'id'>) => {
      const id = `toast-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      setToasts((prev) => [...prev.slice(-3), { ...toast, id }]);
      setTimeout(() => {
        setToasts((prev) => prev.filter((t) => t.id !== id));
      }, 4200);
    },
    []
  );

  const dismissToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const handleToggleDarkMode = useCallback(
    (nextDark: boolean) => {
      setDarkMode(nextDark);
      applyThemeClass(nextDark);
      saveThemePreference(nextDark, user?.id);
      addToast({
        type: 'info',
        title: nextDark ? 'Dark mode enabled' : 'Light mode enabled',
      });
    },
    [applyThemeClass, user?.id, addToast]
  );

  const loadDocuments = useCallback(async () => {
    setLoadingDocs(true);
    try {
      const list = await fetchDocuments();
      setDocuments(list);
      setSelectedDocumentId((prev) => {
        if (prev && list.some((d) => d.id === prev)) return prev;
        return list[0]?.id ?? '';
      });
    } catch (err) {
      addToast({
        type: 'error',
        title: 'Could not load documents',
        description: err instanceof Error ? err.message : 'Please refresh and try again.',
      });
    } finally {
      setLoadingDocs(false);
    }
  }, [addToast]);

  const refreshUsage = useCallback(async (nextUsage?: UsageSummary) => {
    if (nextUsage) {
      setUsage(nextUsage);
      return;
    }
    try {
      const data = await fetchUsage();
      setUsage(data);
    } catch {
      // Non-blocking
    }
  }, []);

  useEffect(() => {
    const unsubscribe = onAuthStateChanged(auth, async (firebaseUser) => {
      if (!firebaseUser) {
        setAuthToken(null);
        setUser(null);
        const savedTheme = loadThemePreference();
        setDarkMode(savedTheme);
        applyThemeClass(savedTheme);
        setCheckingAuth(false);
        return;
      }

      try {
        const token = await firebaseUser.getIdToken();
        setAuthToken(token);
        const mappedUser: User = {
          id: firebaseUser.uid,
          name:
            firebaseUser.displayName?.trim() ||
            firebaseUser.email?.split('@')[0] ||
            'Student',
          email: firebaseUser.email || '',
          emailVerified: firebaseUser.emailVerified,
        };
        setUser(mappedUser);

        const userTheme = loadThemePreference(firebaseUser.uid);
        setDarkMode(userTheme);
        applyThemeClass(userTheme);

        if (firebaseUser.emailVerified) {
          await syncUserProfileToFirestore(firebaseUser);
        }
      } catch (err) {
        console.error('Auth state initialization error:', err);
      } finally {
        setCheckingAuth(false);
      }
    });

    return unsubscribe;
  }, [applyThemeClass]);

  const userId = user?.id;
  const isEmailVerified = Boolean(user?.emailVerified);

  useEffect(() => {
    if (userId && isEmailVerified) {
      void loadDocuments();
      void refreshUsage();
    } else {
      setDocuments([]);
      setUsage(null);
      setSelectedDocumentId('');
      setActiveChatSessionId(null);
      setSearchAllDocs(false);
      setSummaryModalOpen(false);
      setActiveCitation(null);
      setReviewQuiz(null);
      setConfirmDeleteDocId(null);
      setDraftPrompt(null);
      setUploadModalOpen(false);
      if (!userId) {
        setVerificationNotice(null);
      }
    }
  }, [userId, isEmailVerified, loadDocuments, refreshUsage]);

  const handleLogout = async () => {
    try {
      await signOutUser();
    } finally {
      setAuthToken(null);
      setUser(null);
      setUsage(null);
      setActiveTab('chat');
      setActiveCitation(null);
      setMobileMenuOpen(false);
    }
  };

  const handleAccountDeleted = () => {
    setAuthToken(null);
    setUser(null);
    setUsage(null);
    setActiveTab('chat');
    setActiveCitation(null);
    setMobileMenuOpen(false);
  };

  const handleResendVerification = async () => {
    setCheckingVerification(true);
    setVerificationNotice(null);
    try {
      await resendVerificationEmail();
      setVerificationNotice('Verification link sent. Check your inbox.');
      addToast({ type: 'info', title: 'Verification email sent' });
    } catch (err) {
      setVerificationNotice(
        err instanceof Error ? err.message : 'Unable to send verification email right now.'
      );
    } finally {
      setCheckingVerification(false);
    }
  };

  const handleCheckVerification = async () => {
    setCheckingVerification(true);
    setVerificationNotice(null);
    try {
      const refreshed = await refreshCurrentUser();
      if (refreshed) {
        const refreshedToken = await refreshed.getIdToken();
        setAuthToken(refreshedToken);
        setUser({
          id: refreshed.uid,
          name:
            refreshed.displayName?.trim() ||
            refreshed.email?.split('@')[0] ||
            'Student',
          email: refreshed.email || '',
          emailVerified: refreshed.emailVerified,
        });
        if (!refreshed.emailVerified) {
          setVerificationNotice('Not verified yet. Open the link in your email first.');
        } else {
          setVerificationNotice(null);
          addToast({ type: 'success', title: 'Email verified' });
        }
      }
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : 'Unable to refresh verification status.';
      setVerificationNotice(msg);
      addToast({ type: 'error', title: 'Verification check failed', description: msg });
    } finally {
      setCheckingVerification(false);
    }
  };

  const handleSelectSidebarDocument = (docId: string) => {
    if (!isEmailVerified) return;
    const wasMultiDoc = searchAllDocs;
    setSearchAllDocs(false);
    if (docId !== selectedDocumentId || wasMultiDoc) {
      setSelectedDocumentId(docId);
      setActiveChatSessionId(null);
      setActiveCitation(null);
      setMobileChatPane('chat');
      setReviewQuiz(null);
    }
    if (activeTab === 'settings' || activeTab === 'history') {
      setActiveTab('chat');
    }
    setMobileMenuOpen(false);
  };

  const handleDeleteSidebarDocument = async (doc: DocumentItem) => {
    if (!isEmailVerified) return;
    setDeletingDocId(doc.id);
    try {
      await deleteDocument(doc.id);
      void deletePdfFile(doc.id);
      void deleteDocumentChatFromFirestore(doc.id).catch(() => undefined);
      void deleteDocumentSummaryFromFirestore(doc.id).catch(() => undefined);
      void deleteDocumentFlashcardsFromFirestore(doc.id).catch(() => undefined);
      setConfirmDeleteDocId(null);
      if (selectedDocumentId === doc.id) {
        setActiveChatSessionId(null);
        setActiveCitation(null);
        setMobileChatPane('chat');
      }
      await loadDocuments();
      addToast({
        type: 'info',
        title: `Removed "${doc.title}"`,
      });
    } catch (err) {
      addToast({
        type: 'error',
        title: 'Could not delete document',
        description: err instanceof Error ? err.message : undefined,
      });
    } finally {
      setDeletingDocId(null);
    }
  };

  const handleDocumentUploaded = async (
    createdDoc: DocumentItem,
    nextUsage?: UsageSummary
  ) => {
    await loadDocuments();
    if (nextUsage) {
      setUsage(nextUsage);
    } else {
      void refreshUsage();
    }
    setSearchAllDocs(false);
    setSelectedDocumentId(createdDoc.id);
    setActiveChatSessionId(null);
    setActiveCitation(null);
    setMobileChatPane('chat');
    setActiveTab('chat');
  };

  const handleOpenChatSession = (sessionId: string, docId: string) => {
    if (docId === 'all_documents') {
      setSearchAllDocs(true);
    } else {
      setSearchAllDocs(false);
      setSelectedDocumentId(docId);
    }
    setActiveChatSessionId(sessionId);
    setActiveCitation(null);
    setMobileChatPane('chat');
    setActiveTab('chat');
    setMobileMenuOpen(false);
  };

  const handleReviewQuiz = (quiz: QuizItem) => {
    setSelectedDocumentId(quiz.document_id);
    setReviewQuiz(quiz);
    setActiveTab('quizzes');
    setMobileMenuOpen(false);
  };

  const handleOpenCitation = (citation: ActiveCitationState) => {
    setActiveCitation(citation);
    setMobileChatPane('source');
  };

  const handleAskAboutPage = (pageNumber: number) => {
    setDraftPrompt(`Explain the key points on Page ${pageNumber} in more detail.`);
    setMobileChatPane('chat');
    setActiveTab('chat');
  };

  if (checkingAuth) {
    return (
      <div className="min-h-screen bg-slate-50 dark:bg-slate-950 flex items-center justify-center">
        <div className="flex items-center gap-2.5 text-sm text-slate-600 dark:text-slate-300">
          <Loader2 className="h-4 w-4 animate-spin text-indigo-600 dark:text-indigo-400" />
          <span>Loading StudyMate AI...</span>
        </div>
      </div>
    );
  }

  if (!user) {
    return <AuthScreen />;
  }

  const activeNavTitle =
    activeTab === 'settings'
      ? 'Settings'
      : NAV_ITEMS.find((n) => n.id === activeTab)?.label ?? 'Chat';

  const SidebarContent = (
    <div className="flex h-full flex-col bg-white dark:bg-slate-900 border-r border-slate-200 dark:border-slate-800">
      {/* Top: Plain text StudyMate AI with NO logo or icon */}
      <div className="flex items-center justify-between px-5 h-14 border-b border-slate-200 dark:border-slate-800 shrink-0">
        <span className="font-display text-base font-semibold tracking-tight text-slate-900 dark:text-slate-100 whitespace-nowrap">
          StudyMate AI
        </span>
        <button
          type="button"
          onClick={() => setMobileMenuOpen(false)}
          aria-label="Close navigation"
          className="lg:hidden rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      {/* New document button */}
      <div className="p-3.5 pb-2 shrink-0">
        <button
          type="button"
          disabled={!isEmailVerified}
          onClick={() => {
            if (!isEmailVerified) return;
            setUploadModalOpen(true);
            setMobileMenuOpen(false);
          }}
          className="w-full inline-flex items-center justify-center gap-2 rounded-xl bg-indigo-600 px-3.5 py-2.5 text-xs font-medium text-white shadow-xs hover:bg-indigo-700 disabled:opacity-50 disabled:cursor-not-allowed disabled:hover:bg-indigo-600 transition-colors cursor-pointer whitespace-nowrap"
        >
          <Plus className="h-4 w-4 shrink-0" />
          <span>New document</span>
        </button>
      </div>

      {/* Document List (scrollable) */}
      <div className="flex-1 min-h-0 flex flex-col px-3 pt-2 pb-2 overflow-hidden">
        <div className="px-2 pb-1.5 flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-slate-400 dark:text-slate-500 shrink-0">
          <span>Documents</span>
          <span className="font-mono tabular-nums">{isEmailVerified ? documents.length : 0}</span>
        </div>

        <div className="flex-1 overflow-y-auto space-y-1 pr-0.5">
          {!isEmailVerified ? (
            <div className="px-2 py-3 text-xs text-slate-400 dark:text-slate-500 leading-relaxed">
              Verify your email address to access documents and study data.
            </div>
          ) : loadingDocs && documents.length === 0 ? (
            <div className="space-y-2 px-1 py-1 animate-pulse">
              {[1, 2, 3].map((i) => (
                <div
                  key={i}
                  className="h-10 rounded-lg bg-slate-100 dark:bg-slate-800/80"
                />
              ))}
            </div>
          ) : documents.length === 0 ? (
            <div className="px-2 py-3 text-xs text-slate-400 dark:text-slate-500 leading-relaxed">
              No PDFs uploaded yet. Click &ldquo;New document&rdquo; above.
            </div>
          ) : (
            documents.map((doc) => {
              const isSelected = doc.id === selectedDocumentId;
              const isConfirming = confirmDeleteDocId === doc.id;

              return (
                <div
                  key={doc.id}
                  className={`group rounded-lg transition-colors ${
                    isSelected
                      ? 'bg-indigo-50/90 dark:bg-indigo-950/60'
                      : 'hover:bg-slate-100/80 dark:hover:bg-slate-800/60'
                  }`}
                >
                  <div className="flex items-center gap-1 px-2 py-1.5">
                    <button
                      type="button"
                      onClick={() => handleSelectSidebarDocument(doc.id)}
                      className="flex-1 min-w-0 flex items-center gap-2 text-left cursor-pointer"
                    >
                      <FileText
                        className={`h-3.5 w-3.5 shrink-0 ${
                          isSelected
                            ? 'text-indigo-600 dark:text-indigo-400'
                            : 'text-slate-400 dark:text-slate-500'
                        }`}
                      />
                      <div className="min-w-0 flex-1">
                        <div
                          className={`text-xs truncate ${
                            isSelected
                              ? 'font-semibold text-indigo-900 dark:text-indigo-200'
                              : 'font-medium text-slate-700 dark:text-slate-300'
                          }`}
                        >
                          {doc.title}
                        </div>
                        <div className="text-[11px] text-slate-400 dark:text-slate-500 tabular-nums">
                          {doc.page_count} pp.
                        </div>
                      </div>
                    </button>

                    {!isConfirming && (
                      <button
                        type="button"
                        onClick={() => setConfirmDeleteDocId(doc.id)}
                        aria-label={`Delete ${doc.title}`}
                        className="opacity-0 group-hover:opacity-100 focus:opacity-100 rounded p-1 text-slate-400 hover:text-red-600 dark:hover:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/50 transition-opacity cursor-pointer shrink-0"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    )}
                  </div>

                  {isConfirming && (
                    <div className="px-2 pb-2 flex items-center justify-end gap-1.5">
                      <button
                        type="button"
                        disabled={deletingDocId === doc.id}
                        onClick={() => void handleDeleteSidebarDocument(doc)}
                        className="rounded-md bg-red-600 px-2 py-1 text-[11px] font-medium text-white hover:bg-red-700 disabled:opacity-60 cursor-pointer"
                      >
                        {deletingDocId === doc.id ? 'Removing...' : 'Delete'}
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmDeleteDocId(null)}
                        className="rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2 py-1 text-[11px] font-medium text-slate-600 dark:text-slate-300 cursor-pointer"
                      >
                        Cancel
                      </button>
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      </div>

      {/* Links: Chat, Quizzes, Flashcards, History */}
      <nav
        className="border-t border-slate-200 dark:border-slate-800 p-3 space-y-1 shrink-0"
        aria-label="Primary"
      >
        {NAV_ITEMS.map((item) => {
          const Icon = item.icon;
          const isActive = activeTab === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => {
                setActiveTab(item.id);
                setMobileMenuOpen(false);
              }}
              className={`w-full flex items-center gap-2.5 rounded-xl px-3 py-2 text-sm font-medium transition-colors cursor-pointer whitespace-nowrap ${
                isActive
                  ? 'bg-indigo-50 dark:bg-indigo-950/70 text-indigo-700 dark:text-indigo-300'
                  : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800/70 hover:text-slate-900 dark:hover:text-slate-100'
              }`}
            >
              <Icon
                className={`h-4 w-4 shrink-0 ${
                  isActive
                    ? 'text-indigo-600 dark:text-indigo-400'
                    : 'text-slate-400 dark:text-slate-500'
                }`}
              />
              <span>{item.label}</span>
            </button>
          );
        })}
      </nav>

      {/* Bottom: Settings item with gear icon */}
      <div className="border-t border-slate-200 dark:border-slate-800 p-3 shrink-0">
        <button
          type="button"
          onClick={() => {
            setActiveTab('settings');
            setMobileMenuOpen(false);
          }}
          className={`w-full flex items-center justify-between gap-2 rounded-xl px-3 py-2 text-sm font-medium transition-colors cursor-pointer whitespace-nowrap ${
            activeTab === 'settings'
              ? 'bg-indigo-50 dark:bg-indigo-950/70 text-indigo-700 dark:text-indigo-300'
              : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800/70 hover:text-slate-900 dark:hover:text-slate-100'
          }`}
        >
          <span className="flex items-center gap-2.5 min-w-0">
            <Settings
              className={`h-4 w-4 shrink-0 ${
                activeTab === 'settings'
                  ? 'text-indigo-600 dark:text-indigo-400'
                  : 'text-slate-400 dark:text-slate-500'
              }`}
            />
            <span>Settings</span>
          </span>
          <span className="text-[11px] font-normal text-slate-400 dark:text-slate-500 truncate max-w-[96px]">
            {user.name}
          </span>
        </button>
      </div>
    </div>
  );

  const showDesktopSourcePanel = isEmailVerified && activeTab === 'chat' && activeCitation !== null;

  return (
    <div className="h-screen w-full overflow-hidden bg-slate-50 dark:bg-slate-950 flex">
      {/* Pane 1 (Desktop Left Sidebar) */}
      <aside className="hidden lg:block w-64 shrink-0 h-full">
        {SidebarContent}
      </aside>

      {/* Mobile Sidebar Drawer */}
      {mobileMenuOpen && (
        <div className="fixed inset-0 z-50 lg:hidden flex">
          <div
            className="fixed inset-0 bg-slate-950/50 backdrop-blur-[1px]"
            onClick={() => setMobileMenuOpen(false)}
          />
          <aside className="relative z-10 w-72 max-w-[82vw] h-full shadow-xl">
            {SidebarContent}
          </aside>
        </div>
      )}

      {/* Pane 2 (Center Workspace) */}
      <div className="flex-1 min-w-0 flex flex-col h-full">
        {/* Mobile Header & Source Tab Switcher */}
        <header className="lg:hidden flex items-center justify-between gap-3 h-14 px-4 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 shrink-0">
          <div className="flex items-center gap-2.5 min-w-0">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              aria-label="Open menu"
              className="rounded-lg p-1.5 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer shrink-0"
            >
              <Menu className="h-5 w-5" />
            </button>
            <span className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100 truncate">
              {activeNavTitle}
            </span>
          </div>

          {isEmailVerified && activeTab === 'chat' && (
            <div className="flex items-center gap-1 p-1 bg-slate-100 dark:bg-slate-800 rounded-lg shrink-0">
              <button
                type="button"
                onClick={() => setMobileChatPane('chat')}
                className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors cursor-pointer ${
                  mobileChatPane === 'chat'
                    ? 'bg-white dark:bg-slate-900 text-indigo-700 dark:text-indigo-300 shadow-xs'
                    : 'text-slate-600 dark:text-slate-400'
                }`}
              >
                Chat
              </button>
              <button
                type="button"
                onClick={() => setMobileChatPane('source')}
                className={`inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium rounded-md transition-colors cursor-pointer tabular-nums ${
                  mobileChatPane === 'source'
                    ? 'bg-white dark:bg-slate-900 text-indigo-700 dark:text-indigo-300 shadow-xs'
                    : 'text-slate-600 dark:text-slate-400'
                }`}
              >
                <BookOpen className="h-3 w-3" />
                <span>
                  {activeCitation ? `Page ${activeCitation.selectedPage}` : 'PDF'}
                </span>
              </button>
            </div>
          )}
        </header>

        {/* Email verification notice on Settings when unverified */}
        {!isEmailVerified && activeTab === 'settings' && (
          <div className="mx-4 mt-3 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-200 dark:border-amber-900/60 bg-amber-50 dark:bg-amber-950/40 px-4 py-2.5 text-xs text-amber-950 dark:text-amber-200 shrink-0">
            <div className="flex items-start gap-2 min-w-0">
              <Mail className="h-4 w-4 text-amber-700 dark:text-amber-400 mt-0.5 shrink-0" />
              <div className="min-w-0">
                <span className="font-medium">Verify your email address</span>
                <span className="text-amber-800 dark:text-amber-300">
                  {' '}
                  · Confirm {user.email} to unlock study features and sync your profile.
                </span>
                {verificationNotice && (
                  <span className="block text-[11px] text-amber-800 dark:text-amber-300 mt-0.5">
                    {verificationNotice}
                  </span>
                )}
              </div>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                disabled={checkingVerification}
                onClick={() => void handleResendVerification()}
                className="rounded-lg border border-amber-300 dark:border-amber-800 bg-white dark:bg-slate-900 px-2.5 py-1 text-xs font-medium text-amber-900 dark:text-amber-200 hover:bg-amber-100/60 dark:hover:bg-amber-950/60 disabled:opacity-60 cursor-pointer whitespace-nowrap"
              >
                Resend
              </button>
              <button
                type="button"
                disabled={checkingVerification}
                onClick={() => void handleCheckVerification()}
                className="inline-flex items-center gap-1 rounded-lg bg-amber-900 dark:bg-amber-700 px-2.5 py-1 text-xs font-medium text-white hover:bg-amber-800 dark:hover:bg-amber-600 disabled:opacity-60 cursor-pointer whitespace-nowrap"
              >
                <RefreshCw className="h-3 w-3" />
                <span>Refresh</span>
              </button>
            </div>
          </div>
        )}

        {/* Active Center Workspace Content */}
        <main className="flex-1 min-h-0 overflow-y-auto">
          {!isEmailVerified && activeTab !== 'settings' && (
            <div className="flex min-h-full items-center justify-center p-6">
              <div className="w-full max-w-md rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-6 sm:p-8 shadow-xs text-center space-y-5">
                <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl bg-amber-50 dark:bg-amber-950/60 text-amber-600 dark:text-amber-400">
                  <Mail className="h-6 w-6" />
                </div>
                <div className="space-y-2">
                  <h2 className="font-display text-lg font-semibold text-slate-900 dark:text-slate-100">
                    Verify your email to use StudyMate AI
                  </h2>
                  <p className="text-sm text-slate-600 dark:text-slate-400 leading-relaxed">
                    Please confirm{' '}
                    <span className="font-medium text-slate-900 dark:text-slate-200">
                      {user.email}
                    </span>{' '}
                    before accessing documents, chats, summaries, quizzes, flashcards, or history.
                    After opening the link in your inbox, click Refresh below to continue immediately.
                  </p>
                </div>

                {verificationNotice && (
                  <div
                    role="status"
                    className="rounded-xl border border-amber-200 dark:border-amber-900/60 bg-amber-50 dark:bg-amber-950/40 px-3.5 py-2.5 text-xs text-amber-900 dark:text-amber-200"
                  >
                    {verificationNotice}
                  </div>
                )}

                <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-center gap-2.5">
                  <button
                    type="button"
                    disabled={checkingVerification}
                    onClick={() => void handleResendVerification()}
                    className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-4 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-60 cursor-pointer whitespace-nowrap"
                  >
                    {checkingVerification && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                    <span>Resend email</span>
                  </button>
                  <button
                    type="button"
                    disabled={checkingVerification}
                    onClick={() => void handleCheckVerification()}
                    className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-indigo-600 px-4 py-2 text-xs font-medium text-white shadow-xs hover:bg-indigo-700 disabled:opacity-60 cursor-pointer whitespace-nowrap"
                  >
                    <RefreshCw
                      className={`h-3.5 w-3.5 ${checkingVerification ? 'animate-spin' : ''}`}
                    />
                    <span>I&apos;ve verified &mdash; Refresh</span>
                  </button>
                </div>

                <div className="pt-1 border-t border-slate-100 dark:border-slate-800 flex items-center justify-center gap-4 text-xs">
                  <button
                    type="button"
                    onClick={() => setActiveTab('settings')}
                    className="font-medium text-slate-600 dark:text-slate-400 hover:text-indigo-600 dark:hover:text-indigo-400 cursor-pointer"
                  >
                    Open Settings
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleLogout()}
                    className="font-medium text-slate-500 dark:text-slate-400 hover:text-red-600 dark:hover:text-red-400 cursor-pointer"
                  >
                    Sign out
                  </button>
                </div>
              </div>
            </div>
          )}

          {isEmailVerified && activeTab === 'chat' && (
            <>
              <div
                className={`h-full ${
                  mobileChatPane === 'source' ? 'hidden lg:block' : 'block'
                }`}
              >
                <ChatView
                  documents={documents}
                  loadingDocuments={loadingDocs}
                  selectedDocumentId={selectedDocumentId}
                  searchAll={searchAllDocs}
                  activeSessionId={activeChatSessionId}
                  activeCitation={activeCitation}
                  draftPrompt={draftPrompt}
                  usage={usage}
                  onUsageUpdated={(nextUsage) => void refreshUsage(nextUsage)}
                  onConsumeDraftPrompt={() => setDraftPrompt(null)}
                  onSelectDocument={setSelectedDocumentId}
                  onToggleSearchAll={(next) => {
                    setSearchAllDocs(next);
                    setActiveChatSessionId(null);
                    setActiveCitation(null);
                    setMobileChatPane('chat');
                  }}
                  onOpenSummary={() => setSummaryModalOpen(true)}
                  onSelectSession={setActiveChatSessionId}
                  onOpenCitation={handleOpenCitation}
                  onOpenUploadModal={() => setUploadModalOpen(true)}
                  onNotify={addToast}
                />
              </div>

              {/* Mobile PDF / Source Tab Content */}
              {mobileChatPane === 'source' && (
                <div className="h-full lg:hidden">
                  <SourcePanel
                    citation={activeCitation}
                    documentId={activeCitation?.documentId || selectedDocumentId}
                    documentTitle={
                      activeCitation?.documentTitle ||
                      documents.find(
                        (d) => d.id === (activeCitation?.documentId || selectedDocumentId)
                      )?.title
                    }
                    documentFileType={
                      documents.find(
                        (d) => d.id === (activeCitation?.documentId || selectedDocumentId)
                      )?.file_type
                    }
                    variant="mobile"
                    onSelectPage={(page) =>
                      setActiveCitation((prev) =>
                        prev ? { ...prev, selectedPage: page } : null
                      )
                    }
                    onAskAboutPage={handleAskAboutPage}
                    onClose={() => setMobileChatPane('chat')}
                  />
                </div>
              )}
            </>
          )}

          {isEmailVerified && activeTab === 'quizzes' && (
            <QuizzesView
              documents={documents}
              selectedDocumentId={selectedDocumentId}
              initialQuiz={reviewQuiz}
              onSelectDocument={setSelectedDocumentId}
              onQuizSaved={loadDocuments}
              onOpenUploadModal={() => setUploadModalOpen(true)}
              onNotify={addToast}
            />
          )}

          {isEmailVerified && activeTab === 'flashcards' && (
            <FlashcardsView
              userId={user.id}
              documents={documents}
              selectedDocumentId={selectedDocumentId}
              onSelectDocument={setSelectedDocumentId}
              onGoToQuizzes={() => setActiveTab('quizzes')}
              onOpenUploadModal={() => setUploadModalOpen(true)}
              onNotify={addToast}
            />
          )}

          {isEmailVerified && activeTab === 'history' && (
            <HistoryView
              onOpenChatSession={handleOpenChatSession}
              onReviewQuiz={handleReviewQuiz}
              onDataChanged={loadDocuments}
              onNotify={addToast}
            />
          )}

          {activeTab === 'settings' && (
            <SettingsView
              user={user}
              darkMode={darkMode}
              usage={usage}
              documents={documents}
              onToggleDarkMode={handleToggleDarkMode}
              onUserUpdated={setUser}
              onLogout={handleLogout}
              onAccountDeleted={handleAccountDeleted}
              onOpenUploadModal={() => setUploadModalOpen(true)}
              onNotify={addToast}
            />
          )}
        </main>
      </div>

      {/* Pane 3 (Desktop Right Panel: PDF Page / Source Snippet) */}
      {showDesktopSourcePanel && (
        <aside className="hidden lg:block w-96 xl:w-[440px] shrink-0 h-full border-l border-slate-200 dark:border-slate-800">
          <SourcePanel
            citation={activeCitation}
            documentId={activeCitation?.documentId || selectedDocumentId}
            documentTitle={
              activeCitation?.documentTitle ||
              documents.find(
                (d) => d.id === (activeCitation?.documentId || selectedDocumentId)
              )?.title
            }
            documentFileType={
              documents.find(
                (d) => d.id === (activeCitation?.documentId || selectedDocumentId)
              )?.file_type
            }
            variant="desktop"
            onSelectPage={(page) =>
              setActiveCitation((prev) =>
                prev ? { ...prev, selectedPage: page } : null
              )
            }
            onAskAboutPage={handleAskAboutPage}
            onClose={() => setActiveCitation(null)}
          />
        </aside>
      )}

      {isEmailVerified && uploadModalOpen && (
        <UploadModal
          usage={usage}
          onClose={() => setUploadModalOpen(false)}
          onUploaded={handleDocumentUploaded}
          onNotify={addToast}
        />
      )}

      {isEmailVerified && summaryModalOpen && (() => {
        const selectedDocObj = documents.find((d) => d.id === selectedDocumentId);
        return selectedDocObj ? (
          <SummaryModal
            document={selectedDocObj}
            onClose={() => setSummaryModalOpen(false)}
            onNotify={addToast}
          />
        ) : null;
      })()}

      <ToastContainer toasts={toasts} onDismiss={dismissToast} />
    </div>
  );
}
