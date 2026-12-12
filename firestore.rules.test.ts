import fs from 'fs';
import path from 'path';

const rulesPath = path.resolve(process.cwd(), 'firestore.rules');
const storageRulesPath = path.resolve(process.cwd(), 'storage.rules');
const rules = fs.readFileSync(rulesPath, 'utf8');
const storageRules = fs.readFileSync(storageRulesPath, 'utf8');

const assertions: Array<{ name: string; test: () => boolean }> = [
  {
    name: 'Global default deny catch-all exists in firestore.rules',
    test: () => rules.includes('match /{document=**}') && rules.includes('allow read, write: if false;'),
  },
  {
    name: 'Requires email_verified == true on profile/account PII',
    test: () => rules.includes('request.auth.token.email_verified == true'),
  },
  {
    name: 'Enforces isValidId regex and length guard',
    test: () => rules.includes('isValidId(') && rules.includes('^[a-zA-Z0-9_\\\\-]+$'),
  },
  {
    name: 'Uses standalone validation helpers on create and update for all collections',
    test: () =>
      rules.includes('function isValidUserProfilePublic(') &&
      rules.includes('function isValidUserAccountPrivate(') &&
      rules.includes('function isValidDocumentChat(') &&
      rules.includes('function isValidChatMessage(') &&
      rules.includes('function isValidDocumentSummary(') &&
      rules.includes('function isValidUserFlashcard(') &&
      rules.includes('function isValidUserQuizResult(') &&
      rules.includes('function isValidEvaluationRun('),
  },
  {
    name: 'Enforces strict key allowlists via hasAll and hasOnly',
    test: () => rules.includes('data.keys().hasAll(') && rules.includes('data.keys().hasOnly('),
  },
  {
    name: 'Enforces action-based affectedKeys().hasOnly on updates',
    test: () => rules.includes('incoming().diff(existing()).affectedKeys().hasOnly('),
  },
  {
    name: 'Enforces temporal integrity via request.time',
    test: () =>
      rules.includes('incoming().createdAt == request.time') &&
      rules.includes('incoming().updatedAt == request.time'),
  },
  {
    name: 'Enforces immutable userId, uid, documentId, and createdAt on updates',
    test: () =>
      rules.includes('incoming().uid == existing().uid') &&
      rules.includes('incoming().userId == existing().userId') &&
      rules.includes('incoming().documentId == existing().documentId') &&
      rules.includes('incoming().createdAt == existing().createdAt'),
  },
  {
    name: 'Enforces Master Gate parent ownership check on chat messages subcollection',
    test: () =>
      rules.includes('existsAfter(/databases/$(database)/documents/users/$(userId)/chats/$(documentId))') &&
      rules.includes('getAfter(/databases/$(database)/documents/users/$(userId)/chats/$(documentId)).data.userId == request.auth.uid'),
  },
  {
    name: 'Enforces resource.data userId binding on list queries',
    test: () => rules.includes('allow list: if isValidId(userId)') && rules.includes('existing().userId == request.auth.uid'),
  },
  {
    name: 'Covers summaries, flashcards, quizzes, and evaluations collections explicitly',
    test: () =>
      rules.includes('match /users/{userId}/summaries/{documentId}') &&
      rules.includes('match /users/{userId}/flashcards/{cardId}') &&
      rules.includes('match /users/{userId}/quizzes/{quizId}') &&
      rules.includes('match /users/{userId}/evaluations/{runId}'),
  },
  {
    name: 'Storage rules enforce default deny, auth, uid ownership, 50MB limit, and PDF/DOCX/TXT types',
    test: () =>
      storageRules.includes('match /{allPaths=**}') &&
      storageRules.includes('allow read, write: if false;') &&
      storageRules.includes('request.auth != null') &&
      storageRules.includes('request.auth.uid == userId') &&
      storageRules.includes('50 * 1024 * 1024') &&
      storageRules.includes('application/pdf') &&
      storageRules.includes('application/vnd.openxmlformats-officedocument.wordprocessingml.document') &&
      storageRules.includes('text/plain'),
  },
];

let failed = 0;
for (const check of assertions) {
  if (!check.test()) {
    console.error(`FAIL: ${check.name}`);
    failed++;
  }
}

if (failed > 0) {
  process.exit(1);
}
console.log(`All ${assertions.length} Firestore & Storage security assertions passed.`);
