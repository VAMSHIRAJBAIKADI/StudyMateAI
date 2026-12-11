interface CharOrigin {
  divIdx: number;
  rawIdx: number;
}

interface RawInterval {
  start: number;
  end: number;
}

const STOPWORDS = new Set([
  'the', 'and', 'for', 'that', 'with', 'this', 'from', 'are', 'was', 'were',
  'have', 'has', 'had', 'not', 'but', 'can', 'will', 'all', 'any', 'one',
  'two', 'use', 'used', 'using', 'into', 'than', 'then', 'when', 'where',
  'which', 'who', 'what', 'how', 'why', 'its', 'their', 'there', 'they',
  'them', 'your', 'our', 'about', 'also', 'more', 'most', 'some', 'such',
  'only', 'other', 'each', 'many', 'may', 'might', 'should', 'could',
  'would', 'between', 'through', 'during', 'before', 'after', 'above',
  'below', 'page', 'section', 'chapter',
]);

function normalizeTextForSearch(input: string): string {
  return input
    .replace(/[\u00ad\u200b]/g, '')
    .replace(/-\s+/g, '')
    .replace(/[^\p{L}\p{N}\s.,;:!?]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function buildNormalizedPageStream(textItems: string[]): {
  normText: string;
  origins: CharOrigin[];
} {
  const chars: string[] = [];
  const origins: CharOrigin[] = [];
  let lastWasSpace = true;

  for (let divIdx = 0; divIdx < textItems.length; divIdx++) {
    const raw = textItems[divIdx] ?? '';
    for (let rawIdx = 0; rawIdx < raw.length; rawIdx++) {
      const ch = raw[rawIdx];
      if (ch === '\u00ad' || ch === '\u200b') continue;

      if (/\s/.test(ch)) {
        if (!lastWasSpace && chars.length > 0) {
          chars.push(' ');
          origins.push({ divIdx, rawIdx });
          lastWasSpace = true;
        }
        continue;
      }

      const lower = ch.toLowerCase();
      const mapped = /[\p{L}\p{N}.,;:!?]/u.test(lower) ? lower : ' ';
      if (mapped === ' ') {
        if (!lastWasSpace && chars.length > 0) {
          chars.push(' ');
          origins.push({ divIdx, rawIdx });
          lastWasSpace = true;
        }
      } else {
        chars.push(mapped);
        origins.push({ divIdx, rawIdx });
        lastWasSpace = false;
      }
    }

    if (!lastWasSpace && chars.length > 0) {
      chars.push(' ');
      origins.push({ divIdx: -1, rawIdx: -1 });
      lastWasSpace = true;
    }
  }

  return {
    normText: chars.join(''),
    origins,
  };
}

function mergeIntervals(intervals: RawInterval[]): RawInterval[] {
  if (intervals.length <= 1) return intervals;
  const sorted = [...intervals].sort((a, b) => a.start - b.start);
  const merged: RawInterval[] = [sorted[0]];
  for (let i = 1; i < sorted.length; i++) {
    const prev = merged[merged.length - 1];
    const curr = sorted[i];
    if (curr.start <= prev.end + 1) {
      prev.end = Math.max(prev.end, curr.end);
    } else {
      merged.push({ ...curr });
    }
  }
  return merged;
}

function tokenizeContentWords(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 3 && !STOPWORDS.has(w));
}

function addNormRangeToDivMap(
  normStart: number,
  normEnd: number,
  origins: CharOrigin[],
  divRanges: Map<number, RawInterval[]>
): void {
  for (let i = normStart; i < normEnd; i++) {
    const origin = origins[i];
    if (!origin || origin.divIdx < 0 || origin.rawIdx < 0) continue;
    const list = divRanges.get(origin.divIdx) ?? [];
    const last = list[list.length - 1];
    if (last && origin.rawIdx <= last.end + 1) {
      last.end = Math.max(last.end, origin.rawIdx + 1);
    } else {
      list.push({ start: origin.rawIdx, end: origin.rawIdx + 1 });
    }
    divRanges.set(origin.divIdx, list);
  }
}

function matchExactOrSubphrases(
  normPage: string,
  normExcerpt: string,
  origins: CharOrigin[],
  divRanges: Map<number, RawInterval[]>
): boolean {
  if (!normExcerpt || normExcerpt.length < 8) return false;

  let matchedAny = false;

  // 1. Direct full or large substring match
  const directIdx = normPage.indexOf(normExcerpt);
  if (directIdx !== -1) {
    addNormRangeToDivMap(directIdx, directIdx + normExcerpt.length, origins, divRanges);
    return true;
  }

  // 2. Sentence-level matches
  const sentences = normExcerpt
    .split(/(?<=[.!?])\s+|\s{2,}/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 16);

  for (const sent of sentences) {
    let searchFrom = 0;
    while (searchFrom < normPage.length) {
      const idx = normPage.indexOf(sent, searchFrom);
      if (idx === -1) break;
      addNormRangeToDivMap(idx, idx + sent.length, origins, divRanges);
      matchedAny = true;
      searchFrom = idx + sent.length;
    }
  }

  if (matchedAny) return true;

  // 3. Sliding 6-word / 4-word window matches for broken PDF lines or partial chunks
  const words = normExcerpt.split(' ').filter(Boolean);
  for (const windowSize of [7, 5, 4]) {
    if (words.length < windowSize) continue;
    for (let i = 0; i <= words.length - windowSize; i += Math.max(1, Math.floor(windowSize / 2))) {
      const phrase = words.slice(i, i + windowSize).join(' ');
      if (phrase.length < 18) continue;
      const idx = normPage.indexOf(phrase);
      if (idx !== -1) {
        addNormRangeToDivMap(idx, idx + phrase.length, origins, divRanges);
        matchedAny = true;
      }
    }
    if (matchedAny) return true;
  }

  return false;
}

function matchClosestSentences(
  normPage: string,
  normExcerpt: string,
  origins: CharOrigin[],
  divRanges: Map<number, RawInterval[]>
): boolean {
  const excerptSentences = normExcerpt
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 10);

  const queryWordSets = (excerptSentences.length > 0 ? excerptSentences : [normExcerpt]).map(
    (s) => new Set(tokenizeContentWords(s))
  );
  const allExcerptWords = new Set(tokenizeContentWords(normExcerpt));
  if (allExcerptWords.size === 0) return false;

  // Split normPage into sentences (or ~140-char segments if punctuation is sparse)
  const pageSentences: Array<{ start: number; end: number; text: string }> = [];
  const sentenceRegex = /[^.!?]+(?:[.!?]+|$)/g;
  let match: RegExpExecArray | null;
  while ((match = sentenceRegex.exec(normPage)) !== null) {
    const rawSeg = match[0];
    const trimmed = rawSeg.trim();
    if (trimmed.length < 12) continue;
    const leadingSpaces = rawSeg.length - rawSeg.trimStart().length;
    const start = match.index + leadingSpaces;
    const end = start + trimmed.length;
    if (trimmed.length > 260) {
      // Split overly long unpunctuated blocks into overlapping ~150-char slices
      for (let off = 0; off < trimmed.length; off += 120) {
        const sub = trimmed.slice(off, off + 160).trim();
        if (sub.length >= 16) {
          pageSentences.push({
            start: start + off,
            end: Math.min(end, start + off + sub.length),
            text: sub,
          });
        }
      }
    } else {
      pageSentences.push({ start, end, text: trimmed });
    }
  }

  if (pageSentences.length === 0) return false;

  const scored = pageSentences
    .map((ps) => {
      const pageWords = tokenizeContentWords(ps.text);
      if (pageWords.length === 0) return { ...ps, score: 0, shared: 0 };

      let bestScore = 0;
      let bestShared = 0;

      for (const qSet of queryWordSets) {
        if (qSet.size === 0) continue;
        let shared = 0;
        for (const w of pageWords) {
          if (qSet.has(w)) shared++;
        }
        const unionSize = new Set([...pageWords, ...qSet]).size;
        const jaccard = unionSize > 0 ? shared / unionSize : 0;
        const coverage = shared / Math.min(pageWords.length, qSet.size);
        const score = jaccard * 0.55 + coverage * 0.45;
        if (score > bestScore) {
          bestScore = score;
          bestShared = shared;
        }
      }

      // Also score against the whole excerpt as backup
      let wholeShared = 0;
      for (const w of pageWords) {
        if (allExcerptWords.has(w)) wholeShared++;
      }
      const wholeScore = (wholeShared / Math.max(1, pageWords.length)) * 0.85;
      const finalScore = Math.max(bestScore, wholeScore);
      const finalShared = Math.max(bestShared, wholeShared);

      return { ...ps, score: finalScore, shared: finalShared };
    })
    .filter((s) => s.shared >= 2 && s.score >= 0.16)
    .sort((a, b) => b.score - a.score);

  if (scored.length === 0) return false;

  const topScore = scored[0].score;
  const chosen = scored.filter((s) => s.score >= Math.max(0.18, topScore * 0.65)).slice(0, 3);
  for (const item of chosen) {
    addNormRangeToDivMap(item.start, item.end, origins, divRanges);
  }
  return chosen.length > 0;
}

export function clearTextLayerHighlights(
  textDivs: HTMLElement[],
  originalTexts: string[]
): void {
  for (let i = 0; i < textDivs.length; i++) {
    const div = textDivs[i];
    if (!div) continue;
    if (div.dataset.highlighted === 'true') {
      div.textContent = originalTexts[i] ?? div.textContent ?? '';
      delete div.dataset.highlighted;
    }
  }
}

export function applyTextLayerHighlights(params: {
  textDivs: HTMLElement[];
  textItems: string[];
  excerpts: string[];
}): number {
  const { textDivs, textItems, excerpts } = params;
  clearTextLayerHighlights(textDivs, textItems);

  const cleanExcerpts = excerpts
    .map((e) => normalizeTextForSearch(e))
    .filter((e) => e.length >= 4);

  if (cleanExcerpts.length === 0 || textDivs.length === 0) {
    return 0;
  }

  const { normText, origins } = buildNormalizedPageStream(textItems);
  if (!normText) return 0;

  const divRanges = new Map<number, RawInterval[]>();

  for (const excerpt of cleanExcerpts) {
    const matchedExact = matchExactOrSubphrases(normText, excerpt, origins, divRanges);
    if (!matchedExact) {
      matchClosestSentences(normText, excerpt, origins, divRanges);
    }
  }

  let highlightedSpanCount = 0;

  for (const [divIdx, rawIntervals] of divRanges.entries()) {
    const div = textDivs[divIdx];
    const original = textItems[divIdx];
    if (!div || typeof original !== 'string' || original.length === 0) continue;

    const merged = mergeIntervals(rawIntervals);
    if (merged.length === 0) continue;

    const frag = document.createDocumentFragment();
    let cursor = 0;

    for (const range of merged) {
      const start = Math.max(0, Math.min(range.start, original.length));
      const end = Math.max(start, Math.min(range.end, original.length));
      if (start > cursor) {
        frag.appendChild(document.createTextNode(original.slice(cursor, start)));
      }
      if (end > start) {
        const mark = document.createElement('mark');
        mark.className = 'pdf-source-highlight';
        mark.textContent = original.slice(start, end);
        frag.appendChild(mark);
        highlightedSpanCount++;
      }
      cursor = end;
    }

    if (cursor < original.length) {
      frag.appendChild(document.createTextNode(original.slice(cursor)));
    }

    div.textContent = '';
    div.appendChild(frag);
    div.dataset.highlighted = 'true';
  }

  return highlightedSpanCount;
}
