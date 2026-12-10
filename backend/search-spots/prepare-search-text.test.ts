import { describe, expect, it } from 'vite-plus/test';
import { prepareSearchText } from './prepare-search-text';

// SPOT-32, D-127: names and the query are compared in the form prepareSearchText gives

/** Pairs that must give one prepared form, so that a search for one finds the other. */
const SAME: [string, string, string][] = [
  ['Hebrew with vowel marks and without', 'שלום', 'שָׁלוֹם'],
  ['Hebrew with a dagesh and without', 'בראשית', 'בְּרֵאשִׁית'],
  ['Hebrew with a final letter and with the plain one', 'מלך', 'מלכ'],
  ['Hebrew final mem and the plain mem', 'שלום', 'שלומ'],
  ['Hebrew final nun and the plain nun', 'גן', 'גנ'],
  ['Hebrew final pe and the plain pe', 'סוף', 'סופ'],
  ['Hebrew final tsadi and the plain tsadi', 'ארץ', 'ארצ'],
  ['Arabic with marks and without', 'أحمد', 'أَحْمَد'],
  ['Arabic with an alef with hamza and the plain alef', 'أحمد', 'احمد'],
  ['Arabic with an alef with hamza below and the plain alef', 'إسرائيل', 'اسرائيل'],
  ['Arabic with an alef with madda and the plain alef', 'آمنة', 'امنة'],
  ['Arabic ta marbuta and ha', 'مدرسة', 'مدرسه'],
  ['Russian yo and ye', 'ёлка', 'елка'],
  ['Russian capital yo and the plain ye', 'Ёлка', 'елка'],
  ['Russian in capitals and in small letters', 'ПАРК ГОРЬКОГО', 'парк горького'],
  ['Latin in capitals and in small letters', 'CAT CORNER', 'cat corner'],
  ['Latin in mixed case', 'Cat Corner', 'cAT cORNER'],
  ['a name of mixed languages', 'Café שָׁלוֹם مدرسة ЁЛКА', 'café שלומ مدرسه елка'],
];

describe('names that must be found by one another (SPOT-32, D-127)', () => {
  it.each(SAME)('gives one prepared form for %s', (_name, first, second) => {
    expect(prepareSearchText(first)).toBe(prepareSearchText(second));
    expect(prepareSearchText(first)).not.toBe('');
  });
});

describe('names that stay apart (SPOT-32, D-127)', () => {
  // a function that gave one form for everything would pass every pair above
  it.each([
    ['two Hebrew words', 'חתול', 'חתולה'],
    ['two other Hebrew letters', 'גן', 'גל'],
    ['two Arabic words', 'مدرسة', 'مسجد'],
    ['two Latin words', 'cat', 'dog'],
    ['two Russian words', 'парк', 'ёлка'],
    ['two words of two languages', 'cat', 'חתול'],
    ['a name and a part of it', 'cat corner', 'cat'],
    ['two digits', '1', '2'],
  ])('gives two forms for %s', (_name, first, second) => {
    expect(prepareSearchText(first)).not.toBe(prepareSearchText(second));
  });
});

describe('what the prepared form no longer holds (SPOT-32, D-127)', () => {
  const HEBREW_POINTS = /[֑-ׇ]/u;
  const FINAL_LETTERS = /[ךםןףץ]/u;
  const ARABIC_MARKS = /[ً-ٰٟ]/u;

  it('holds no Hebrew points', () => {
    expect(prepareSearchText('שָׁלוֹם בְּרֵאשִׁית')).not.toMatch(HEBREW_POINTS);
  });

  it('holds no Hebrew final letters', () => {
    expect(prepareSearchText('מלך שלום גן סוף ארץ')).not.toMatch(FINAL_LETTERS);
  });

  it('holds no Arabic marks', () => {
    expect(prepareSearchText('أَحْمَد مُحَمَّد')).not.toMatch(ARABIC_MARKS);
  });

  it('holds no capital letters, in any alphabet that has them', () => {
    const prepared = prepareSearchText('ABC ПАРК Ёлка');
    expect(prepared).toBe(prepared.toLowerCase());
  });

  it('holds no ё', () => {
    expect(prepareSearchText('ёлка Ёж')).not.toMatch(/ё/u);
  });
});

describe('text of every kind never throws (SPOT-32, D-127, ROB-02)', () => {
  const NASTY: [string, string][] = [
    ['an empty string', ''],
    ['one space', ' '],
    ['spaces and tabs', ' \t\n\r '],
    ['an apostrophe', "'"],
    ['a typographic apostrophe', '’'],
    ['an apostrophe inside a name', "Be'er Sheva"],
    ['a typographic apostrophe inside a name', 'Be’er Sheva'],
    ['a Hebrew geresh and gershayim', 'צה״ל ג׳ינס'],
    ['1,000 characters', 'a'.repeat(1000)],
    ['1,000 Hebrew characters with points', 'שָׁ'.repeat(500)],
    ['100,000 characters', 'ת'.repeat(100_000)],
    ['emoji', '🐱🐈‍⬛'],
    ['a lone high surrogate', '\uD800'],
    ['a lone low surrogate', '\uDC00'],
    ['a null character', '\u0000'],
    ['direction marks', '‏‎‮‬abc'],
    ['a zero-width joiner', 'a‍b'],
    ['marks with no letter', 'ְֱًٌ'],
    ['regex characters', '.*+?^${}()|[]\\'],
    ['markup', '<script>alert(1)</script>'],
    ['a JSON operator', '{"$ne":1}'],
    ['digits', '0123456789'],
    ['Arabic-Indic digits', '٠١٢٣٤٥٦٧٨٩'],
  ];

  it.each(NASTY)('gives a string for %s', (_name, text) => {
    expect(() => prepareSearchText(text)).not.toThrow();
    expect(typeof prepareSearchText(text)).toBe('string');
  });

  it('gives the empty string for the empty string', () => {
    expect(prepareSearchText('')).toBe('');
  });

  it.each(NASTY)('gives the same form each time, for %s', (_name, text) => {
    expect(prepareSearchText(text)).toBe(prepareSearchText(text));
  });

  // SPOT-32: a name prepared and a query typed with the same letters must meet
  it('finds a name by its own prepared form', () => {
    const name = 'פארק הירקון';
    expect(prepareSearchText(name).includes(prepareSearchText('הירקונ'))).toBe(true);
    expect(prepareSearchText(name).includes(prepareSearchText('הירקון'))).toBe(true);
  });
});
