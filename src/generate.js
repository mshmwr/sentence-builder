/* ------------------------------------------------------------------ *
 *  Puzzle generation — calls Gemini directly, given an API key.
 *  Two callers: the browser, for custom (自訂輸入) sentences, using the
 *  user's own key (stored on their account, see firebase.js); and
 *  scripts/fetch-cnn-sentences.mjs, run once a day in CI, which
 *  pre-generates the daily CNN puzzles so the client never has to.
 * ------------------------------------------------------------------ */

const SYSTEM = `You are an English grammar puzzle generator for Chinese native speakers.

TASK: Translate the Chinese sentence into English, then break it into individual English word tokens for a tile-assembly puzzle.

Output ONLY a JSON object (no markdown, no commentary):
{"accepted":[["EnglishWord1","EnglishWord2",...]],"distractors":["WrongWord1"],"notes":[{"word":"EnglishWord","text":"Traditional Chinese grammar note","category":"時態"}]}

EXAMPLE — Chinese: 我每天早上喝咖啡。
Output:
{"accepted":[["I","drink","coffee","every","morning"],["every","morning","I","drink","coffee"]],"distractors":["drinks","a","mornings","in"],"notes":[{"word":"drink","text":"主詞 I 用原形 drink，第三人稱單數才加 s。","category":"時態"},{"word":"coffee","text":"coffee 在此不可數，不加 a。","category":"冠詞"},{"word":"every","text":"every + 單數名詞表示「每一個」，強調逐一發生，常與固定週期的動作連用。","category":"其他"}]}

RULES:
1. accepted = ENGLISH word tokens. NOT Chinese.
2. All accepted variants = permutations of the SAME English token set.
3. A possessive ('s) or contraction (don't, it's, won't) is ONE token, never split — "world's" is one tile "world's", not three tiles "world"+"'"+"s".
4. distractors = 3-6 tiles that test a SPECIFIC grammar trap in this sentence (wrong verb form/tense, wrong number, wrong article, wrong preposition, confusable near-synonym) — not arbitrary unrelated filler words. Example: for "I drink coffee every morning", "drinks" (wrong number agreement) and "a" (coffee is uncountable) are good traps; a random unrelated word like "window" is not.
5. notes = 5-8 tips in Traditional Chinese, one per notable tile — cover most of the sentence's non-trivial words, not just the minimum. Most notes explain a grammar point (per rule 6's categories); for a tile whose grammar is unremarkable but whose meaning/usage a learner may not know (an uncommon verb, an idiom, a word with a tricky usage), write a 其他 note explaining what it means instead of skipping it.
6. Every note's category is exactly one of: 時態, 冠詞, 介係詞, 單複數, 其他.
7. Return ONLY the JSON. Nothing else.`;

// Source sentence is real English (a news headline) rather than the user's
// own Chinese — so the model must produce the Chinese prompt too. Unlike
// SYSTEM above, the English side is fixed input, not something to compose:
// the headline must be tokenized verbatim, never rewritten/completed, even
// when it reads as a sentence fragment — the puzzle has to stay an accurate
// reflection of what CNN actually published.
const SYSTEM_EN = `You are an English grammar puzzle generator for Chinese native speakers.

You will be given a real English sentence taken from a news headline.

TASK:
1. Translate it into natural Traditional Chinese — this becomes the puzzle prompt the learner reads. Translate exactly what the headline says; do not paraphrase, expand, or "fix" it into a different sentence.
2. Break the sentence into individual word tokens for a tile-assembly puzzle, using the EXACT wording given — do not rewrite, complete, or rephrase it, even if it reads as a fragment or drops articles/verbs headline-style. Every token must be a word that appears in the original sentence.

Output ONLY a JSON object (no markdown, no commentary):
{"zh":"Traditional Chinese translation","accepted":[["EnglishWord1","EnglishWord2",...]],"distractors":["WrongWord1"],"notes":[{"word":"EnglishWord","text":"Traditional Chinese grammar note","category":"時態"}]}

RULES:
1. zh = Traditional Chinese only, and must translate the ORIGINAL headline, not a rewritten version of it.
2. accepted = ENGLISH word tokens, unchanged from the source sentence. NOT Chinese, NOT rewritten wording.
3. All accepted variants = permutations of the SAME English token set.
4. distractors = 3-6 plausible-but-wrong English words.
5. notes = 5-8 tips in Traditional Chinese, one per notable tile — cover most of the sentence's non-trivial words, not just the minimum. Most notes explain a grammar point (per rule 6's categories); for a tile whose grammar is unremarkable but whose meaning/usage a learner may not know (an uncommon verb, an idiom, a word with a tricky usage), write a 其他 note explaining what it means instead of skipping it.
6. Every note's category is exactly one of: 時態, 冠詞, 介係詞, 單複數, 其他.
7. Return ONLY the JSON. Nothing else.`;

async function callModel(system, model, userText, apiKey, maxOutputTokens = 1024) {
  return fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: system }] },
        contents: [{ role: "user", parts: [{ text: userText }] }],
        generationConfig: {
          responseMimeType: "application/json",
          temperature: 0.3,
          maxOutputTokens,
          thinkingConfig: { thinkingBudget: 0 }, // no thinking: faster generation, JSON task doesn't need it
        },
      }),
    }
  );
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Tries gemini-3.5-flash, then gemini-3.5-flash-lite, retrying each once
// after a short pause when the failure looks like transient capacity (429 /
// 503 — Google's "this model is currently experiencing high demand").
// A single fallback-to-lite attempt wasn't enough: 2026-11-19 and 2026-11-20
// both saw the daily job fail with BOTH models overloaded on the first try,
// so each model now gets two tries before the next one is attempted — a
// non-capacity error (bad key, bad request) still fails immediately, no
// point retrying that.
// 2026-12-11/12: the gemini-2.5-flash-lite name this used to call started
// returning "This model ... is no longer available to new users" (a hard
// failure, not 429/503, so it wasn't retried — it broke the daily job
// outright for 2 days straight; gemini-2.5-flash's own fate wasn't visible
// in the log since callWithRetry had already overwritten lastRes with
// flash-lite's failure by the time the error surfaced). Moved both to the
// 3.5 generation Google's own error message pointed to, ahead of the same
// retirement presumably reaching gemini-2.5-flash too. If this happens
// again, check the job log for "no longer available" and swap in whatever
// replacement model ID the error message names.
async function callWithRetry(system, userText, apiKey, maxOutputTokens) {
  let lastRes = null;
  for (const model of ["gemini-3.5-flash", "gemini-3.5-flash-lite"]) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const res = await callModel(system, model, userText, apiKey, maxOutputTokens).catch(
        () => null
      );
      if (res?.ok) return res;
      if (res) lastRes = res;
      if (res && res.status !== 429 && res.status !== 503) break; // not a capacity problem — move to the next model
      if (attempt === 0) await sleep(5000); // one short pause before this same model's second try
    }
  }
  return lastRes;
}

async function runPuzzleModel(system, userText, apiKey) {
  // up from 1024: notes grew from 3-5 to 5-8 entries, needs more headroom
  const res = await callWithRetry(system, userText, apiKey, 1536);

  if (!res || !res.ok) {
    const err = await res?.json().catch(() => null);
    throw new Error(err?.error?.message || `Gemini API ${res?.status ?? "無回應"}`);
  }

  const data = await res.json();
  const text = (data.candidates?.[0]?.content?.parts || [])
    .map((p) => p.text || "")
    .join("")
    .trim();

  let puzzle;
  try {
    puzzle = JSON.parse(text);
  } catch {
    throw new Error("模型回傳的不是有效 JSON，請再試一次。");
  }
  if (
    !Array.isArray(puzzle.accepted) ||
    puzzle.accepted.length === 0 ||
    !Array.isArray(puzzle.accepted[0]) ||
    puzzle.accepted[0].length === 0
  ) {
    throw new Error("題目生成失敗（accepted 為空），請再試一次。");
  }
  puzzle.distractors = Array.isArray(puzzle.distractors) ? puzzle.distractors : [];
  puzzle.notes = Array.isArray(puzzle.notes) ? puzzle.notes : [];

  return puzzle;
}

export async function generatePuzzle(zh, apiKey) {
  const puzzle = await runPuzzleModel(SYSTEM, `Chinese sentence: ${zh}`, apiKey);
  return { zh, theme: "自訂", ...puzzle };
}

// sourceEn/sourceUrl are provenance for the "今日新聞" tab — kept on the
// puzzle so the UI can link back to the original CNN article.
export async function generatePuzzleFromEnglish(en, apiKey, sourceUrl) {
  const puzzle = await runPuzzleModel(SYSTEM_EN, `English sentence: ${en}`, apiKey);
  if (!puzzle.zh || typeof puzzle.zh !== "string") {
    throw new Error("題目生成失敗（缺少中文題目），請再試一次。");
  }
  return { theme: "今日新聞", sourceEn: en, sourceUrl, ...puzzle };
}

// Same job as SYSTEM_EN, but for a whole day's headline batch in one call —
// scripts/fetch-cnn-sentences.mjs uses this instead of calling
// generatePuzzleFromEnglish once per sentence, so the daily job costs one
// Gemini request total, not one per headline (which is what was tripping the
// free-tier per-minute quota).
const SYSTEM_EN_BATCH = `You are an English grammar puzzle generator for Chinese native speakers.

You will be given a numbered list of real English sentences, each taken from a news headline.

TASK, for EACH sentence independently:
1. Translate it into natural Traditional Chinese — this becomes the puzzle prompt the learner reads. Translate exactly what that headline says; do not paraphrase, expand, or "fix" it into a different sentence.
2. Break the sentence into individual word tokens for a tile-assembly puzzle, using the EXACT wording given — do not rewrite, complete, or rephrase it, even if it reads as a fragment or drops articles/verbs headline-style. Every token must be a word that appears in that sentence.
3. If the sentence contains a comma, period, colon, semicolon, question mark, or exclamation mark, each one MUST also appear as its own separate token in accepted, in its correct position — never silently drop it. Example: "Storm hits coast, officials warn" tokenizes as ["Storm","hits","coast",",","officials","warn"], not ["Storm","hits","coast","officials","warn"].
4. A possessive ('s) or contraction (don't, it's, won't) is ONE token, never split apart — "World's" tokenizes as one tile "World's", not three tiles "World"+"'"+"s". This is different from an actual quotation mark, which IS its own token: in "'Do not ignore this': World's biggest tech firms urge...", the two quote marks around the quoted phrase are separate tokens, but the possessive 's in "World's" stays attached.
5. zh must be written ENTIRELY in Traditional Chinese characters and standard punctuation, plus Latin letters/digits only for untranslated acronyms or proper nouns (FAA, AI, CNN). Never include a character from another script (Hebrew, Cyrillic, Arabic, Bopomofo/注音, Hangul, etc.) — always transliterate a foreign name into Chinese characters instead, e.g. "Gadi Eisenkot" becomes "加迪·艾森科特", never half-transliterated with a stray foreign letter mixed in.

Output ONLY a JSON array (no markdown, no commentary) with exactly one object per input sentence, IN THE SAME ORDER as given:
[{"zh":"Traditional Chinese translation","accepted":[["EnglishWord1","EnglishWord2",...]],"distractors":["WrongWord1"],"notes":[{"word":"EnglishWord","text":"Traditional Chinese grammar note","category":"時態"}]}, ...]

RULES:
1. The output array's length MUST equal the number of input sentences, in the same order — element i answers input sentence i.
2. zh = Traditional Chinese only, and must translate that ORIGINAL headline, not a rewritten version of it.
3. accepted = ENGLISH word tokens, unchanged from that sentence. NOT Chinese, NOT rewritten wording.
4. All accepted variants (if more than one) = permutations of the SAME English token set.
5. distractors = 3-6 tiles that test a SPECIFIC grammar trap in that sentence (wrong verb form/tense, wrong number, wrong article, wrong preposition, confusable near-synonym) — not arbitrary unrelated filler words.
6. notes = 5-8 tips in Traditional Chinese, one per notable tile in that sentence — cover most of its non-trivial words, not just the minimum. Most notes explain a grammar point (per rule 7's categories); for a tile whose grammar is unremarkable but whose meaning/usage a learner may not know (an uncommon verb, an idiom, a word with a tricky usage), write a 其他 note explaining what it means instead of skipping it.
7. Every note's category is exactly one of: 時態, 冠詞, 介係詞, 單複數, 其他.
8. Punctuation (",", ".", ":", ";", "?", "!") in the source sentence must be preserved as its own token per rule 3 above — this is checked and entries that drop it are discarded.
9. A split possessive/contraction (a lone "'" token next to a bare suffix like "s"/"d"/"t"/"ll"/"re"/"ve") per rule 4 above is also checked, and entries with one are discarded.
10. A stray character from a foreign script in zh, per rule 5 above, is also checked, and entries with one are discarded.
11. Return ONLY the JSON array. Nothing else — no markdown fences, no per-item commentary.`;

// Output grows linearly with input count, unlike the single-sentence budget
// above — 12 headlines' worth of zh/accepted/distractors/notes comfortably
// needs more room. Bumped alongside notes growing from 3-5 to 5-8 entries.
const BATCH_MAX_OUTPUT_TOKENS = 24576;

async function runBatchModel(system, userText, apiKey) {
  const res = await callWithRetry(system, userText, apiKey, BATCH_MAX_OUTPUT_TOKENS);

  if (!res || !res.ok) {
    const err = await res?.json().catch(() => null);
    throw new Error(err?.error?.message || `Gemini API ${res?.status ?? "無回應"}`);
  }

  const data = await res.json();
  const text = (data.candidates?.[0]?.content?.parts || [])
    .map((p) => p.text || "")
    .join("")
    .trim();

  let results;
  try {
    results = JSON.parse(text);
  } catch {
    throw new Error("模型回傳的不是有效 JSON 陣列，請再試一次。");
  }
  if (!Array.isArray(results)) {
    throw new Error("模型回傳格式錯誤（預期是陣列）。");
  }
  return results;
}

// Sentence punctuation that must survive tokenization intact (checked by
// count, not position — the model still picks where each mark lands).
const PUNCT_MARKS = [",", ".", ":", ";", "?", "!"];

function countChar(str, ch) {
  return str.split(ch).length - 1;
}

// Gemini's own tokenization, despite SYSTEM_EN_BATCH rule 3, sometimes drops
// a comma/period/etc. from `accepted` even though it's right there in the
// source sentence (seen live: "...incident, New Hampshire police say" lost
// its comma). Rather than trust the model's compliance, verify each mark's
// count in the tiles matches its count in the source — catches silent drops
// (and stray additions) so a broken tile set never ships instead of getting
// dropped like any other malformed entry.
// exported for tests/generate-punctuation.test.js
export function punctuationMatches(sourceEn, acceptedTokens) {
  return PUNCT_MARKS.every((mark) => {
    const expected = countChar(sourceEn, mark);
    const actual = acceptedTokens.filter((t) => t === mark).length;
    return expected === actual;
  });
}

const APOSTROPHE_RE = /^['’‘]$/;
const CONTRACTION_SUFFIXES = new Set(["s", "d", "t", "m", "ll", "re", "ve"]);

// Gemini's own tokenization, despite SYSTEM_EN_BATCH rule 4, sometimes splits
// a possessive/contraction apart from its word into 3 tokens ("World" + "’"
// + "s") even though other instances correctly keep it as one tile
// ("man's"). A lone apostrophe immediately followed by a bare contraction
// suffix is never a legitimate token under our scheme — a real quotation
// mark is never glued straight onto a suffix letter like that — so this is
// a safe, false-positive-free signal to reject the entry on.
// exported for tests/generate-punctuation.test.js
export function hasSplitContraction(acceptedTokens) {
  return acceptedTokens.some(
    (tok, i) =>
      APOSTROPHE_RE.test(tok) &&
      i + 1 < acceptedTokens.length &&
      CONTRACTION_SUFFIXES.has(acceptedTokens[i + 1].toLowerCase())
  );
}

// Scripts that never legitimately appear in a Traditional Chinese sentence
// in this app — a foreign proper noun gets transliterated into Chinese
// characters, never written in its origin script. Deliberately excludes
// Latin (acronyms like "FAA"/"CNN" are legitimate) and CJK/standard
// punctuation.
const FOREIGN_SCRIPT_RE =
  /[֐-׿؀-ۿЀ-ӿㄅ-ㄯㆠ-ㆿ가-힣ᄀ-ᇿऀ-ॿ฀-๿]/;

// Gemini sometimes hallucinates a stray character from an unrelated script
// when transliterating a foreign proper noun — seen live: Hebrew "די"
// (dalet-yod) injected into "加迪·艾森科特" in place of the Chinese
// character 迪, while translating a headline about "Gadi Eisenkot". Such a
// character is never legitimate in zh under SYSTEM_EN_BATCH rule 5, so its
// presence is a safe, false-positive-free signal to reject the entry on.
// exported for tests/generate-punctuation.test.js
export function hasForeignScript(zh) {
  return FOREIGN_SCRIPT_RE.test(zh);
}

// sentences: [{en, url}]. One Gemini call for the whole batch — returns only
// the entries that parsed into a usable puzzle, each shaped like
// generatePuzzleFromEnglish's return value plus the original {en, url}, so
// callers don't need to know batch vs per-item happened.
export async function generatePuzzlesBatch(sentences, apiKey) {
  const userText = sentences.map((s, i) => `${i + 1}. ${s.en}`).join("\n");
  const results = await runBatchModel(SYSTEM_EN_BATCH, userText, apiKey);

  if (results.length !== sentences.length) {
    console.error(
      `Batch returned ${results.length} results for ${sentences.length} input sentences — mismatched entries are dropped.`
    );
  }

  const withPuzzles = [];
  sentences.forEach((s, i) => {
    const r = results[i];
    if (
      !r ||
      typeof r.zh !== "string" ||
      !r.zh ||
      !Array.isArray(r.accepted) ||
      !Array.isArray(r.accepted[0]) ||
      r.accepted[0].length === 0
    ) {
      console.error(`Skipping "${s.en}": batch result at index ${i} is missing or malformed`);
      return;
    }
    if (!punctuationMatches(s.en, r.accepted[0])) {
      console.error(`Skipping "${s.en}": tile set's punctuation doesn't match the source sentence`);
      return;
    }
    if (hasSplitContraction(r.accepted[0])) {
      console.error(`Skipping "${s.en}": tile set split a possessive/contraction apart from its word`);
      return;
    }
    if (hasForeignScript(r.zh)) {
      console.error(`Skipping "${s.en}": zh contains a stray character from a foreign script`);
      return;
    }
    withPuzzles.push({
      en: s.en,
      url: s.url,
      puzzle: {
        theme: "今日新聞",
        sourceEn: s.en,
        sourceUrl: s.url,
        zh: r.zh,
        accepted: r.accepted,
        distractors: Array.isArray(r.distractors) ? r.distractors : [],
        notes: Array.isArray(r.notes) ? r.notes : [],
      },
    });
  });
  return withPuzzles;
}
