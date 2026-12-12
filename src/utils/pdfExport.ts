import { jsPDF } from 'jspdf';
import type { DocumentSummaryItem, FlashcardItem, QuizItem } from '../types';

function slugifyFilename(input: string, suffix: string): string {
  const base = input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return `${base || 'studymate-export'}-${suffix}.pdf`;
}

function addDocumentHeader(doc: jsPDF, badge: string, title: string, subtitle?: string): number {
  const pageWidth = doc.internal.pageSize.getWidth();
  const margin = 16;

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(9);
  doc.setTextColor(79, 70, 229); // Indigo accent
  doc.text(`STUDYMATE AI · ${badge.toUpperCase()}`, margin, 16);

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(16);
  doc.setTextColor(15, 23, 42);
  const wrappedTitle = doc.splitTextToSize(title, pageWidth - margin * 2) as string[];
  doc.text(wrappedTitle, margin, 24);
  let y = 24 + wrappedTitle.length * 7;

  if (subtitle) {
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(9.5);
    doc.setTextColor(100, 116, 139);
    doc.text(subtitle, margin, y + 1);
    y += 7;
  }

  doc.setDrawColor(226, 232, 240);
  doc.setLineWidth(0.4);
  doc.line(margin, y + 1, pageWidth - margin, y + 1);

  return y + 9;
}

function addPageFooters(doc: jsPDF): void {
  const totalPages = doc.getNumberOfPages();
  const pageWidth = doc.internal.pageSize.getWidth();
  const pageHeight = doc.internal.pageSize.getHeight();

  for (let i = 1; i <= totalPages; i++) {
    doc.setPage(i);
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(8.5);
    doc.setTextColor(148, 163, 184);
    doc.text(
      `Exported from StudyMate AI · ${new Date().toLocaleDateString()}`,
      16,
      pageHeight - 10
    );
    doc.text(`Page ${i} of ${totalPages}`, pageWidth - 16, pageHeight - 10, {
      align: 'right',
    });
  }
}

export function exportSummaryToPdf(summary: DocumentSummaryItem): void {
  const doc = new jsPDF({ unit: 'mm', format: 'a4' });
  const pageWidth = doc.internal.pageSize.getWidth();
  const pageHeight = doc.internal.pageSize.getHeight();
  const margin = 16;
  const maxWidth = pageWidth - margin * 2;

  let y = addDocumentHeader(
    doc,
    'Document Summary',
    summary.documentTitle,
    `Updated ${new Date(summary.updatedAt).toLocaleDateString()}`
  );

  const ensureSpace = (needed: number) => {
    if (y + needed > pageHeight - 18) {
      doc.addPage();
      y = 18;
    }
  };

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(12);
  doc.setTextColor(15, 23, 42);
  doc.text('Overview', margin, y);
  y += 6;

  doc.setFont('helvetica', 'normal');
  doc.setFontSize(10.5);
  doc.setTextColor(51, 65, 85);
  const paragraphs = summary.summary.split(/\n{2,}/).filter((p) => p.trim().length > 0);
  for (const para of paragraphs) {
    const lines = doc.splitTextToSize(para.trim(), maxWidth) as string[];
    for (const line of lines) {
      ensureSpace(6);
      doc.text(line, margin, y);
      y += 5.4;
    }
    y += 3;
  }

  y += 3;
  ensureSpace(14);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(12);
  doc.setTextColor(15, 23, 42);
  doc.text('Key Points', margin, y);
  y += 7;

  doc.setFont('helvetica', 'normal');
  doc.setFontSize(10.5);
  doc.setTextColor(51, 65, 85);
  summary.keyPoints.forEach((pt, idx) => {
    const bulletText = `${idx + 1}. ${pt}`;
    const lines = doc.splitTextToSize(bulletText, maxWidth - 3) as string[];
    ensureSpace(lines.length * 5.4 + 3);
    for (let i = 0; i < lines.length; i++) {
      doc.text(lines[i], i === 0 ? margin : margin + 4, y);
      y += 5.3;
    }
    y += 2;
  });

  addPageFooters(doc);
  doc.save(slugifyFilename(summary.documentTitle, 'summary'));
}

export function exportFlashcardsToPdf(params: {
  documentTitle: string;
  cards: FlashcardItem[];
}): void {
  const { documentTitle, cards } = params;
  const doc = new jsPDF({ unit: 'mm', format: 'a4' });
  const pageWidth = doc.internal.pageSize.getWidth();
  const pageHeight = doc.internal.pageSize.getHeight();
  const margin = 16;
  const maxWidth = pageWidth - margin * 2;
  const masteredCount = cards.filter((c) => c.status === 'mastered').length;

  let y = addDocumentHeader(
    doc,
    'Flashcards Deck',
    documentTitle,
    `${cards.length} cards · ${masteredCount} mastered`
  );

  cards.forEach((card, idx) => {
    const frontLines = doc.splitTextToSize(card.front, maxWidth - 6) as string[];
    const backLines = doc.splitTextToSize(card.back, maxWidth - 6) as string[];
    const blockHeight = 14 + frontLines.length * 5.2 + backLines.length * 5 + 8;

    if (y + blockHeight > pageHeight - 18) {
      doc.addPage();
      y = 18;
    }

    doc.setFont('helvetica', 'bold');
    doc.setFontSize(9.5);
    doc.setTextColor(79, 70, 229);
    const meta = [
      `Card ${idx + 1}`,
      card.sourcePage ? `Page ${card.sourcePage}` : null,
      card.status === 'mastered' ? 'Mastered' : 'Learning',
    ]
      .filter(Boolean)
      .join(' · ');
    doc.text(meta, margin, y);
    y += 5.5;

    doc.setFont('helvetica', 'bold');
    doc.setFontSize(10.5);
    doc.setTextColor(15, 23, 42);
    for (const line of frontLines) {
      doc.text(line, margin + 2, y);
      y += 5.1;
    }

    y += 1.5;
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(10);
    doc.setTextColor(51, 65, 85);
    for (const line of backLines) {
      doc.text(line, margin + 2, y);
      y += 4.9;
    }

    y += 3;
    doc.setDrawColor(226, 232, 240);
    doc.setLineWidth(0.25);
    doc.line(margin, y, pageWidth - margin, y);
    y += 6;
  });

  addPageFooters(doc);
  doc.save(slugifyFilename(documentTitle, 'flashcards'));
}

export function exportQuizResultToPdf(quiz: QuizItem): void {
  const doc = new jsPDF({ unit: 'mm', format: 'a4' });
  const pageWidth = doc.internal.pageSize.getWidth();
  const pageHeight = doc.internal.pageSize.getHeight();
  const margin = 16;
  const maxWidth = pageWidth - margin * 2;

  const isCompleted = quiz.score !== null;
  const pct =
    quiz.score !== null
      ? Math.round((quiz.score / Math.max(1, quiz.question_count)) * 100)
      : null;

  const subtitleParts = [
    `${quiz.difficulty.charAt(0).toUpperCase() + quiz.difficulty.slice(1)} difficulty`,
    quiz.quiz_mode === 'weak_areas' ? 'Weak-Areas Practice' : 'Standard Quiz',
    `${quiz.question_count} questions`,
    isCompleted ? `Score: ${quiz.score}/${quiz.question_count} (${pct}%)` : 'In progress',
  ];

  let y = addDocumentHeader(doc, 'Quiz Report', quiz.document_title, subtitleParts.join(' · '));

  const ensureSpace = (needed: number) => {
    if (y + needed > pageHeight - 18) {
      doc.addPage();
      y = 18;
    }
  };

  quiz.questions.forEach((q, idx) => {
    const userChoice = quiz.answers?.[idx] ?? '';
    const isCorrect = isCompleted && userChoice === q.correctAnswer;

    const qText = `${idx + 1}. ${q.question}`;
    const qLines = doc.splitTextToSize(qText, maxWidth) as string[];
    ensureSpace(qLines.length * 5.2 + 24);

    doc.setFont('helvetica', 'bold');
    doc.setFontSize(10.5);
    doc.setTextColor(15, 23, 42);
    for (const line of qLines) {
      ensureSpace(6);
      doc.text(line, margin, y);
      y += 5.2;
    }

    if (isCompleted) {
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(9);
      doc.setTextColor(isCorrect ? 5 : 185, isCorrect ? 150 : 28, isCorrect ? 105 : 28);
      doc.text(
        isCorrect ? 'Status: Correct' : 'Status: Incorrect',
        margin,
        y + 0.5
      );
      y += 5;
    }

    doc.setFont('helvetica', 'normal');
    doc.setFontSize(9.5);
    q.options.forEach((opt, oIdx) => {
      const letter = String.fromCharCode(65 + oIdx);
      const tags: string[] = [];
      if (isCompleted && opt === q.correctAnswer) tags.push('Correct answer');
      if (userChoice === opt) tags.push('Your answer');
      const suffix = tags.length > 0 ? ` [${tags.join(' · ')}]` : '';
      const optLines = doc.splitTextToSize(`   ${letter}. ${opt}${suffix}`, maxWidth) as string[];
      ensureSpace(optLines.length * 4.8 + 1);
      if (isCompleted && opt === q.correctAnswer) {
        doc.setTextColor(5, 122, 85);
      } else if (isCompleted && userChoice === opt && opt !== q.correctAnswer) {
        doc.setTextColor(185, 28, 28);
      } else {
        doc.setTextColor(71, 85, 105);
      }
      for (const line of optLines) {
        doc.text(line, margin, y);
        y += 4.7;
      }
    });

    if (isCompleted && q.explanation) {
      const expText = `Explanation: ${q.explanation}${q.sourcePage ? ` (Page ${q.sourcePage})` : ''}`;
      const expLines = doc.splitTextToSize(expText, maxWidth - 4) as string[];
      ensureSpace(expLines.length * 4.7 + 4);
      doc.setFont('helvetica', 'italic');
      doc.setFontSize(9.2);
      doc.setTextColor(71, 85, 105);
      y += 1;
      for (const line of expLines) {
        doc.text(line, margin + 2, y);
        y += 4.6;
      }
    }

    y += 4;
    doc.setDrawColor(226, 232, 240);
    doc.setLineWidth(0.25);
    doc.line(margin, y, pageWidth - margin, y);
    y += 6;
  });

  addPageFooters(doc);
  doc.save(slugifyFilename(quiz.document_title, 'quiz-results'));
}
