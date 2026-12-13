// The form a name and a query are compared in (D-127), so that spellings of one word meet. Search
// matches spot names only: each stored name goes through here when the list is loaded, and so does
// the typed text, so nothing stored changes.

/** Hebrew cantillation marks and points (U+0591 to U+05BD and the rest of that block). */
const HEBREW_MARKS = /[\u0591-\u05BD\u05BF\u05C1\u05C2\u05C4\u05C5\u05C7]/gu;

/** Arabic vowel and Quran marks, then the tatweel (U+0640), a stretching line that is no letter. */
const ARABIC_MARKS =
  /[\u0610-\u061A\u064B-\u065F\u0670\u06D6-\u06DC\u06DF-\u06E8\u06EA-\u06ED\u0640]/gu;

/** The final Hebrew letters become the plain ones; the Arabic letters take one form each; Russian "ё" is "е". */
const PLAIN_LETTER: Readonly<Record<string, string>> = {
  ך: 'כ',
  ם: 'מ',
  ן: 'נ',
  ף: 'פ',
  ץ: 'צ',
  أ: 'ا',
  إ: 'ا',
  آ: 'ا',
  ٱ: 'ا',
  ة: 'ه',
  ى: 'ي',
  ی: 'ي',
  ک: 'ك',
  ё: 'е',
};
const LETTERS_WITH_FORMS = new RegExp(`[${Object.keys(PLAIN_LETTER).join('')}]`, 'gu');

export const prepareSearchText = (text: string): string =>
  text
    .normalize('NFC')
    .toLowerCase()
    .replace(HEBREW_MARKS, '')
    .replace(ARABIC_MARKS, '')
    .replace(LETTERS_WITH_FORMS, (letter) => PLAIN_LETTER[letter] ?? letter)
    .replace(/\s+/gu, ' ')
    .trim();
