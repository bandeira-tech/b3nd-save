/// <reference lib="deno.ns" />
/**
 * The three parts of search a client and a door hold without the rest:
 * `./search/text` (the one definition of a match), `./search/door` (what
 * a door reads off a locator) and `./search/refusal` (what a search slot
 * holds when it was refused). What they reach, by walking the module
 * graph; the definition, by the vectors the conformance check draws from;
 * and `matchRanges`, against the definition itself.
 */

import { assert, assertEquals, assertThrows } from "@std/assert";
import { fromFileUrl } from "@std/path";
import {
  fold,
  matches,
  matchesWords,
  matchRanges,
  MAX_TERMS,
  MAX_WORD,
  parseSearch,
  relevance,
  RELEVANCE_WHOLE,
  RELEVANCE_WORDS,
  SEARCH_PARAM,
  SearchError,
  type TextRange,
  words,
} from "./text.ts";
import {
  INDEX_PARAM,
  indexAsked,
  isSearch,
  literalScope,
  parseIndexKey,
  withIndex,
} from "./door.ts";
import {
  isSearchRefusal,
  SEARCH_REFUSAL_CODES,
  searchRefusal,
} from "./refusal.ts";
import * as search from "./mod.ts";
import { VOCABULARY } from "./conformance.ts";
import * as locator from "./locator.ts";
import * as declared from "./declared.ts";
import * as declaration from "./declaration.ts";
import * as rank from "./rank.ts";

// ── What the exports reach ──────────────────────────────────────────

const ROOT = new URL("../../", import.meta.url);

interface Edge {
  specifier: string;
}
interface Module {
  specifier: string;
  dependencies?: { code?: Edge; type?: Edge }[];
}

/**
 * Every module reached from the file a subpath of `deno.json` exports, by
 * `deno info --json`: imports of code and of types alike, each path from
 * the repository's root.
 */
async function reached(subpath: string): Promise<string[]> {
  const config = JSON.parse(
    await Deno.readTextFile(new URL("deno.json", ROOT)),
  ) as { exports: Record<string, string> };
  const entry = config.exports[subpath];
  assert(entry !== undefined, `deno.json exports ${subpath}`);
  const { code, stdout, stderr } = await new Deno.Command(Deno.execPath(), {
    args: ["info", "--json", fromFileUrl(new URL(entry, ROOT))],
    stdout: "piped",
    stderr: "piped",
  }).output();
  assertEquals(code, 0, new TextDecoder().decode(stderr));
  const graph = JSON.parse(new TextDecoder().decode(stdout)) as {
    roots: string[];
    modules: Module[];
    redirects: Record<string, string>;
  };
  const modules = new Map(graph.modules.map((m) => [m.specifier, m]));
  const seen = new Set<string>();
  const walk = [...graph.roots];
  while (walk.length > 0) {
    // A specifier as written (`jsr:…`) is listed under what it resolves to.
    const asked = walk.pop()!;
    const at = graph.redirects[asked] ?? asked;
    if (seen.has(at)) continue;
    seen.add(at);
    for (const dependency of modules.get(at)?.dependencies ?? []) {
      for (const edge of [dependency.code, dependency.type]) {
        if (edge !== undefined) walk.push(edge.specifier);
      }
    }
  }
  // Nothing in the graph that the walk did not find, and the other way.
  assertEquals([...seen].sort(), [...modules.keys()].sort());
  return [...seen].map((s) =>
    s.startsWith(ROOT.href) ? s.slice(ROOT.href.length) : s
  )
    .sort();
}

/**
 * What a module that runs in a browser as it is must not name. The walk
 * above already shows it imports nothing from outside; these are the
 * globals and the imports a graph does not show.
 */
const RUNTIME_ONLY = [
  /\bDeno\s*\./,
  /\bprocess\s*\./,
  /\bBuffer\b/,
  /\brequire\s*\(/,
  /\bimport\s*\(/,
  /\bimport\.meta\b/,
  /["'](node|npm|jsr|https?):/,
];

async function runsAnywhere(files: string[]): Promise<void> {
  for (const file of files) {
    assert(!/^[a-z]+:/.test(file), `${file} is outside the repository`);
    const source = await Deno.readTextFile(new URL(file, ROOT));
    for (const pattern of RUNTIME_ONLY) {
      assert(!pattern.test(source), `${file} names ${pattern}`);
    }
  }
}

Deno.test("light exports - ./search/text reaches text.ts and nothing else", async () => {
  const files = await reached("./search/text");
  assertEquals(files, ["src/search/text.ts"]);
  await runsAnywhere(files);
});

Deno.test("light exports - ./search/door reaches door.ts and text.ts and nothing else", async () => {
  const files = await reached("./search/door");
  assertEquals(files, ["src/search/door.ts", "src/search/text.ts"]);
  await runsAnywhere(files);
});

Deno.test("light exports - ./search/refusal reaches refusal.ts and nothing else", async () => {
  const files = await reached("./search/refusal");
  assertEquals(files, ["src/search/refusal.ts"]);
  await runsAnywhere(files);
});

Deno.test("light exports - the whole of ./search does reach a store, so the walk would see one", async () => {
  const files = await reached("./search");
  assert(files.includes("src/sqlite/store.ts"), files.join("\n"));
  assert(files.some((f) => !f.startsWith("src/")), "and modules from outside");
});

Deno.test("light exports - they are the functions the nodes call, not copies", () => {
  assertEquals(locator.literalScope, literalScope);
  assertEquals(locator.isSearch, isSearch);
  assertEquals(locator.INDEX_PARAM, INDEX_PARAM);
  assertEquals(declared.indexAsked, indexAsked);
  assertEquals(declared.withIndex, withIndex);
  assertEquals(declaration.parseIndexKey, parseIndexKey);
  assertEquals(rank.relevance, relevance);
  assertEquals(rank.RELEVANCE_WHOLE, RELEVANCE_WHOLE);
  assertEquals(rank.RELEVANCE_WORDS, RELEVANCE_WORDS);
  assertEquals(search.isSearchRefusal, isSearchRefusal);
  assertEquals(search.searchRefusal, searchRefusal);
  assertEquals(search.SEARCH_REFUSAL_CODES, SEARCH_REFUSAL_CODES);
});

// ── The definition, by its vectors ──────────────────────────────────

/**
 * Every word the conformance check writes and asks with, and how it
 * folds: accents, case, ç, a ligature, digits.
 */
const FOLDED: Record<string, string> = {
  "Ana": "ana",
  "anais": "anais",
  "Anatomia": "anatomia",
  "José": "jose",
  "jose": "jose",
  "JOSEFINA": "josefina",
  "dentist": "dentist",
  "dente": "dente",
  "dental": "dental",
  "Tuesday": "tuesday",
  "terça": "terca",
  "Terra": "terra",
  "café": "cafe",
  "cafeteria": "cafeteria",
  "São": "sao",
  "Paulo": "paulo",
  "paula": "paula",
  "2026": "2026",
  "20": "20",
  "ﬁle": "file",
  "file": "file",
  "naïve": "naive",
  "Ünïcödé": "unicode",
  "x": "x",
  "receipt": "receipt",
  "recibo": "recibo",
};

Deno.test("text export - the contract's constants", () => {
  assertEquals(SEARCH_PARAM, "search");
  assertEquals(MAX_TERMS, 8);
  assertEquals(MAX_WORD, 64);
  assertEquals(RELEVANCE_WHOLE, 4096);
  assertEquals(RELEVANCE_WORDS, 4095);
});

Deno.test("text export - every word of the conformance corpus folds as the table says", () => {
  // A word added to the corpus must be added to the table.
  assertEquals([...VOCABULARY].sort(), Object.keys(FOLDED).sort());
  for (const [written, folded] of Object.entries(FOLDED)) {
    assertEquals(fold(written), folded, written);
    assertEquals(words(written), [folded], written);
    // Found by itself, by its folded form, and by every start of it.
    for (let n = 1; n <= folded.length; n++) {
      assert(matches(written, folded.slice(0, n)), `${written} ${n}`);
    }
    assert(matches(written, written.toUpperCase()), written);
    assert(matches(folded, written), written);
  }
});

Deno.test("text export - accents, case, ç and compatibility forms do not count", () => {
  assertEquals(fold("TERÇA-feira, à noite"), "terca-feira, a noite");
  assertEquals(fold("coração"), "coracao");
  assertEquals(fold("José"), "jose");
  assertEquals(fold("ｆｕｌｌ ｗｉｄｔｈ"), "full width");
  assertEquals(fold("x² ㎏ ½"), "x2 kg 1⁄2");
  assertEquals(words("x² ㎏ ½"), ["x2", "kg", "1", "2"]);
  assertEquals(words("ǅ Ⅻ ①"), ["dz", "xii", "1"]);
  // Every start of a word, and no middle of one.
  assert(matches("Ação de graças", "ACAO gra"));
  assert(matches("ﬁle", "fi"));
  assert(!matches("Ação de graças", "cao"));
  assert(!matches("dentista", "tist"));
});

Deno.test("text export - the match rule: every search word starts a word of the text", () => {
  const said = words("Ana Souza, dentist on Tuesday");
  assertEquals(said, ["ana", "souza", "dentist", "on", "tuesday"]);
  assert(matchesWords(said, parseSearch("dent tue")));
  assert(matchesWords(said, parseSearch("TUE Dent a")));
  assert(matchesWords(said, parseSearch("an ana")));
  assert(!matchesWords(said, parseSearch("dent wed")));
  assert(!matchesWords(said, parseSearch("uesday")));
});

Deno.test("text export - a long word is its first 64 code points, in a text and in a search alike", () => {
  const hex = "0123456789abcdef".repeat(4);
  assertEquals(hex.length, 64);
  // An account segment as an adopter writes it: "u-" and 64 hex, 66
  // characters. The hyphen separates, so the 64 hex are one word, whole,
  // at exactly the longest a word may be: nothing is cut.
  const account = `u-${hex}`;
  assertEquals(account.length, 66);
  assertEquals(words(account), ["u", hex]);
  assertEquals(parseSearch(account).terms, ["u", hex]);
  const uri = `mutable://app/orgs/acme/${account}/notes/7`;
  assertEquals(words(uri), [
    "mutable",
    "app",
    "orgs",
    "acme",
    "u",
    hex,
    "notes",
    "7",
  ]);
  assert(matches(uri, account));
  assert(matches(uri, hex));
  assert(matches(uri, hex.slice(0, 12)));
  assert(matches(uri, hex.toUpperCase()));
  // Another account, different in its last character only, is not found.
  assert(!matches(uri, `${hex.slice(0, 63)}0`));
  assertEquals(matchRanges(uri, hex), [{ start: 26, end: 90 }]);
  assertEquals(uri.slice(26, 90), hex);

  // With no separator the run is 65 letters and digits: one word, cut to
  // its first 64, so its last character does not count, in the text or in
  // the search. Two ids that differ only there are one word.
  const joined = `u${hex}`;
  assertEquals(joined.length, 65);
  assertEquals(words(joined), [joined.slice(0, 64)]);
  assertEquals(parseSearch(joined).terms, [joined.slice(0, 64)]);
  assert(matches(joined, joined));
  assert(matches(joined, `${joined.slice(0, 64)}0`));
  assertEquals(matchRanges(joined, joined), [{ start: 0, end: 64 }]);

  // Code points, not UTF-16 units: a cut never splits a pair.
  const wide = "𝒜".repeat(70);
  assertEquals(words(wide), ["a".repeat(64)]);
  const deseret = "𐐀".repeat(70);
  assertEquals(Array.from(words(deseret)[0]).length, 64);
  assertEquals(matchRanges(deseret, deseret), [{ start: 0, end: 128 }]);
});

Deno.test("text export - no words and more than eight are refused", () => {
  assertThrows(() => parseSearch(""), SearchError);
  assertThrows(() => parseSearch("  ,, "), SearchError);
  assertThrows(() => parseSearch("a b c d e f g h i"), SearchError);
  assertThrows(() => matches("a b c d e f g h i", "a b c d e f g h i"));
  assertThrows(() => matchRanges("a b", " "), SearchError);
  // Eight distinct words, however often they are written.
  assertEquals(parseSearch("a b c d e f g h A B").terms.length, MAX_TERMS);
  const refused = assertThrows(() => parseSearch(""), SearchError);
  assertEquals(refused.code, "INVALID_URI");
});

Deno.test("text export - relevance: whole words first, then the record that says less", () => {
  const search = parseSearch("dent");
  const whole = words("dent");
  const longer = words("dentist");
  const wordy = words("dent, and a good deal more beside it");
  assertEquals(relevance(whole, search), 4096 + 4095 - 1);
  assertEquals(relevance(longer, search), 4095 - 1);
  assertEquals(relevance(wordy, search), 4096 + 4095 - 8);
  assert(relevance(whole, search) > relevance(wordy, search));
  assert(relevance(wordy, search) > relevance(longer, search));
  // Two search words, one said whole.
  assertEquals(
    relevance(words("Ana dentist"), parseSearch("ana dent")),
    4096 + 4095 - 2,
  );
});

// ── Ranges ──────────────────────────────────────────────────────────

/** The parts of `text` that `search` marks. */
function marked(text: string, search: string): string[] {
  const ranges = matchRanges(text, search);
  assert(ranges !== null, `${JSON.stringify(text)} is traced`);
  return ranges.map(({ start, end }) => text.slice(start, end));
}

Deno.test("matchRanges - marks the written characters the search words reach", () => {
  assertEquals(matchRanges("Ana Souza, dentista", "dent so"), [
    { start: 4, end: 6 },
    { start: 11, end: 15 },
  ]);
  assertEquals(marked("Ana Souza, dentista", "dent so"), ["So", "dent"]);
  // Every word a search word starts, each time it is written.
  assertEquals(marked("ana, Ana e ANATOMIA", "an"), ["an", "An", "AN"]);
  // The longest search word that starts a word.
  assertEquals(marked("dentista", "d den dent"), ["dent"]);
  // A middle or an end of a word is not a match.
  assertEquals(marked("dentista", "tista"), []);
  // The words found here are marked, though another is found nowhere.
  assertEquals(marked("Dentist forms", "dent tue"), ["Dent"]);
  assertEquals(marked("", "a"), []);
  assertEquals(marked(" ,, ", "a"), []);
});

Deno.test("matchRanges - accents, case, ç: the original is marked, as written", () => {
  assertEquals(marked("José Conceição", "jose conc"), ["José", "Conc"]);
  assertEquals(marked("José Conceição", "conceic"), ["Conceiç"]);
  assertEquals(marked("São Paulo, terça", "sao terc"), ["São", "terç"]);
  assertEquals(marked("Ünïcödé", "UNICO"), ["Ünïcö"]);
  assertEquals(marked("naïve", "nai"), ["naï"]);
  // An accent written as a combining mark goes with its letter, and one
  // in the middle of what is matched is inside the range.
  assertEquals(marked("José e café", "jose caf"), [
    "José",
    "caf",
  ]);
  assertEquals(marked("Jósé", "jos"), ["Jós"]);
  assertEquals(marked("á̧b", "a"), ["á̧"]);
  // A mark before the word is not part of it.
  assertEquals(matchRanges("́abc", "ab"), [{ start: 1, end: 3 }]);
});

Deno.test("matchRanges - a character that folds to several letters is taken whole", () => {
  assertEquals(marked("ﬁle", "f"), ["ﬁ"]);
  assertEquals(marked("ﬁle", "fi"), ["ﬁ"]);
  assertEquals(marked("ﬁle", "fil"), ["ﬁl"]);
  assertEquals(marked("5 ㎏ net", "k"), ["㎏"]);
  assertEquals(marked("ǅ", "d"), ["ǅ"]);
  assertEquals(marked("Ⅻ", "xi"), ["Ⅻ"]);
  assertEquals(marked("ｆｕｌｌ", "fu"), ["ｆｕ"]);
  assertEquals(marked("x²", "x2"), ["x²"]);
  // One character, two words: one range.
  assertEquals(marked("½", "1 2"), ["½"]);
  assertEquals(marked("½", "2"), ["½"]);
  // A character that folds to a word between separators.
  assertEquals(marked("abc㈱", "abc 株"), ["abc", "㈱"]);
});

Deno.test("matchRanges - letters that fold into one are taken together", () => {
  // Conjoining jamo, written apart, fold into one syllable.
  const han = "한";
  assertEquals(fold(han), "한");
  assertEquals(marked(`${han}글`, "한"), [han]);
  assertEquals(marked(`${han}글`, "한글"), [
    `${han}글`,
  ]);
  // A syllable already whole is one character.
  assertEquals(marked("한글 사전", "한 사"), ["한", "사"]);
  // Compatibility jamo fold to a syllable and a letter left over.
  assertEquals(fold("ㅎㅏㄴ"), "하ᄂ");
  assertEquals(marked("ㅎㅏㄴ", "하"), ["ㅎㅏ"]);
});

Deno.test("matchRanges - a letter is lowered where it stands", () => {
  // A capital sigma is ς at the end of a word and σ inside one, so the
  // search that finds it differs, and the range is the same letters.
  assertEquals(fold("ΟΔΟΣ"), "οδος");
  assertEquals(fold("ΟΔΟΣΑ"), "οδοσα");
  assertEquals(marked("ΟΔΟΣ ΜΟΥ", "οδος"), ["ΟΔΟΣ"]);
  assertEquals(marked("ΟΔΟΣΑ", "οδοσ"), ["ΟΔΟΣ"]);
  assertEquals(marked("ΟΔΟΣΑ", "οδος"), []);
  // İ is i and a dot, which goes with the marks.
  assertEquals(marked("İstanbul", "ist"), ["İst"]);
  assertEquals(marked("STRASSE straße", "stras"), ["STRAS"]);
});

Deno.test("matchRanges - indices are UTF-16 units, and never split a pair", () => {
  assertEquals(matchRanges("😀 𝒜na", "an"), [{ start: 3, end: 6 }]);
  assertEquals(marked("😀 𝒜na", "an"), ["𝒜n"]);
  assertEquals(marked("a\ud800b", "b"), ["b"]);
  // Not well-formed UTF-16: two halves of a pair that a mark keeps apart.
  // `fold` takes the mark out, which makes them one letter; they are
  // marked together.
  const halves = "\ud801\u0301\udc00";
  assertEquals(fold(halves), "𐐨");
  assertEquals(matchRanges(`a ${halves} b`, "𐐨"), [{ start: 2, end: 5 }]);
});

const MARKS = /\p{M}+/gu;

Deno.test("matchRanges - every code point is traced: folding moves no letter across a character", () => {
  // What `trace` rests on, checked on the Unicode this runtime carries.
  // Past the marks, which all go, a decomposed text holds only starters,
  // so decomposing a text is decomposing its characters; and each lowers
  // to one code point.
  const skip = /^[\p{Cn}\p{Co}\p{Cs}]$/u;
  let checked = 0;
  for (let point = 0; point <= 0x10ffff; point++) {
    const char = String.fromCodePoint(point);
    if (skip.test(char)) continue;
    checked++;
    const kept = char.normalize("NFKD").replace(MARKS, "");
    for (const letter of kept) {
      const where = `U+${point.toString(16)} holds U+${
        letter.codePointAt(0)!.toString(16)
      }`;
      assertEquals(
        `${letter}̴`.normalize("NFD"),
        `${letter}̴`,
        `${where}, which moves past a mark`,
      );
      assertEquals(
        `ͅ${letter}`.normalize("NFD"),
        `ͅ${letter}`,
        `${where}, which a mark moves past`,
      );
      assertEquals(Array.from(letter.toLowerCase()).length, 1, where);
    }
    // Between two letters it is traced, and the letter before it is
    // marked alone, or with it when it is nothing but marks.
    const text = `x${char}y`;
    const ranges = matchRanges(text, "x");
    assert(ranges !== null, `U+${point.toString(16)} is traced`);
    assertEquals(
      ranges[0],
      { start: 0, end: kept === "" ? 1 + char.length : 1 },
      `U+${point.toString(16)}`,
    );
  }
  assert(checked > 140_000, `${checked} code points checked`);
});

Deno.test("matchRanges - every pair of conjoining jamo is traced to both", () => {
  for (let l = 0x1100; l <= 0x1112; l++) {
    for (let v = 0x1161; v <= 0x1175; v++) {
      const written = String.fromCodePoint(l, v);
      const syllable = written.normalize("NFC");
      assertEquals(syllable.length, 1);
      assertEquals(marked(`a ${written}b`, syllable), [written]);
      for (const t of [0x11a8, 0x11c2]) {
        const three = written + String.fromCodePoint(t);
        assertEquals(marked(`${three} a`, three.normalize("NFC")), [three]);
      }
    }
  }
});

/**
 * The ranges, by the definition and nothing of `matchRanges`: fold every
 * start of the text, and see where each character's letters land in the
 * fold of the whole. A start is steady when its fold opens the fold of the
 * whole (a sigma aside, which is lowered by what follows it). Quadratic,
 * and only for short texts.
 */
function rangesByDefinition(text: string, search: string): TextRange[] {
  const sigma = (s: string) => s.replaceAll("ς", "σ");
  const whole = fold(text);
  const steady: { at: number; length: number }[] = [];
  let at = 0;
  for (const char of ["", ...text]) {
    at += char.length;
    const start = sigma(fold(text.slice(0, at)));
    if (sigma(whole).startsWith(start)) {
      steady.push({ at, length: start.length });
    }
  }
  const { terms } = parseSearch(search);
  const out: TextRange[] = [];
  for (const found of whole.matchAll(/[\p{L}\p{N}]+/gu)) {
    const word = Array.from(found[0]).slice(0, MAX_WORD).join("");
    let reach = 0;
    for (const term of terms) {
      if (word.startsWith(term)) reach = Math.max(reach, term.length);
    }
    if (reach === 0) continue;
    const from = found.index;
    const to = from + reach;
    // The last steady start at or before the word; the end of the first
    // steady start that holds the last letter, with the marks after it.
    const start = steady.filter((s) => s.length <= from).at(-1)!.at;
    const length = steady.find((s) => s.length >= to)!.length;
    const end = steady.filter((s) => s.length === length).at(-1)!.at;
    const before = out.at(-1);
    if (before !== undefined && start < before.end) {
      before.end = Math.max(before.end, end);
    } else out.push({ start, end });
  }
  return out;
}

/** Characters that fold in every way `fold` knows. */
const AWKWARD = [
  ..."abcxyzABZ019",
  ..." ,-_/.'",
  ..."éçãÜïñ",
  "é",
  "́",
  "̧",
  "̴",
  "ͅ",
  ..."ﬁǆǅ㎏½²①⑴Ⅻ№℡…ªº㈱㍿ŉ",
  "ﷺ",
  ..."ΣσςΟΔΑ",
  ..."İıßẞÅΩK",
  "ᄒ",
  "ᅡ",
  "ᆫ",
  "ᄀ",
  ..."ㅎㅏㄴ한글",
  ..."ｆｕＬ",
  ..."हिन्दी",
  ..."العَرَبِيَّة",
  "😀",
  "𝒜",
  "𐐀",
  "𐐨",
  "‍",
  "­",
  "\ud800",
  "\udc00",
];

function prng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

Deno.test("matchRanges - on random awkward texts, the ranges are the definition's", () => {
  const random = prng(20261221);
  const pick = <T>(list: readonly T[]): T =>
    list[Math.floor(random() * list.length)];
  let ranges = 0;
  for (let n = 0; n < 6000; n++) {
    const text = Array.from(
      { length: 1 + Math.floor(random() * 12) },
      () => pick(AWKWARD),
    ).join("");
    // Search words: starts of the text's own words, and some that are not.
    const said = words(text);
    const terms: string[] = [];
    for (let k = 1 + Math.floor(random() * 3); k > 0; k--) {
      if (said.length > 0 && random() < 0.8) {
        const word = Array.from(pick(said));
        terms.push(
          word.slice(0, 1 + Math.floor(random() * word.length)).join(""),
        );
      } else terms.push(pick(["a", "x", "zz", "1", "σ"]));
    }
    const search = terms.join(" ");
    const got = matchRanges(text, search);
    const where = `${JSON.stringify(text)} for ${JSON.stringify(search)}`;
    assert(got !== null, `${where} is traced`);
    assertEquals(got, rangesByDefinition(text, search), where);
    // The words it finds are the words `words` reads.
    for (const word of said) {
      assert(
        matchRanges(text, word)!.length > 0,
        `${where}: the word ${word} is found`,
      );
    }
    let last = 0;
    for (const { start, end } of got) {
      assert(last <= start && start < end && end <= text.length, where);
      last = end;
    }
    ranges += got.length;
  }
  assert(ranges > 3000, `${ranges} ranges compared`);
});

// ── The door ────────────────────────────────────────────────────────

Deno.test("door export - the literal scope of a locator is what a door judges it by", () => {
  const account = `u-${"0123456789abcdef".repeat(4)}`;
  const root = `mutable://app/orgs/acme/${account}/`;
  assertEquals(
    literalScope(`${root}notes/{id}?search=dent&limit=5`),
    `${root}notes/`,
  );
  assertEquals(literalScope(`${root}{kind}/{id}?search=dent`), root);
  assertEquals(literalScope(`${root}**?fn=find&search=dent`), root);
  assertEquals(literalScope(`${root}notes/7`), `${root}notes/7`);
  // A hole in the account's place leaves the org: wider than her root.
  const wide = literalScope(
    "mutable://app/orgs/acme/{account}/notes/{id}?search=dent",
  );
  assertEquals(wide, "mutable://app/orgs/acme/");
  assert(!wide.startsWith(root));
  // The query never widens it, whatever it holds.
  assertEquals(
    literalScope(`${root}notes/{id}?search=a&cursor=mutable://app/x/{y}`),
    `${root}notes/`,
  );
});

Deno.test("door export - whether a locator is a search, and the index it names", () => {
  const base = "mutable://app/accounts/ana/notes/{id}";
  assert(isSearch(`${base}?search=dent`));
  assert(isSearch(`${base}?limit=5&search=`));
  assert(!isSearch(base));
  assert(!isSearch(`${base}?limit=5`));
  assertEquals(INDEX_PARAM, "x-search.index");
  assertEquals(indexAsked(`${base}?search=dent`), null);
  assertEquals(indexAsked(base), null);
  assertEquals(
    indexAsked(`${base}?search=dent&x-search.index=app-a.notes@1`),
    "app-a.notes@1",
  );
  assertEquals(
    indexAsked(`${base}?search=dent&x-search.index=app-a.notes%401`),
    "app-a.notes@1",
  );
  assertThrows(
    () => indexAsked(`${base}?search=a&x-search.index=a@1&x-search.index=b@1`),
    SearchError,
    "twice",
  );
  const named = withIndex(`${base}?search=dent`, "app-a.notes@1");
  assertEquals(indexAsked(named), "app-a.notes@1");
  assertEquals(withIndex(named, null), `${base}?search=dent`);
});

Deno.test("door export - name@version, read or refused", () => {
  assertEquals(parseIndexKey("app-a.notes@1"), {
    name: "app-a.notes",
    version: 1,
  });
  assertEquals(parseIndexKey("org/app.notes@12"), {
    name: "org/app.notes",
    version: 12,
  });
  for (
    const wrong of [
      "",
      "notes",
      "notes@",
      "notes@0",
      "notes@01",
      "notes@1.5",
      "notes@-1",
      "Notes@1",
      "@1",
      "notes@1@",
      "notes@1234567890",
    ]
  ) {
    const refused = assertThrows(
      () => parseIndexKey(wrong),
      SearchError,
      "name@version",
    );
    assertEquals(refused.code, "INVALID_URI", wrong);
  }
});

// ── The refusal ─────────────────────────────────────────────────────

Deno.test("refusal export - a slot is told apart, a refusal is built, and the codes are the contract's", () => {
  assertEquals([...SEARCH_REFUSAL_CODES], [
    "deadline",
    "engine",
    "store",
    "unserved",
    "filling",
    "spent",
  ]);
  for (const code of SEARCH_REFUSAL_CODES) {
    const refusal = searchRefusal(code, "why");
    assertEquals(refusal, { refused: { code, message: "why" } });
    assert(isSearchRefusal(refusal), code);
    // As it comes back off a wire.
    assert(isSearchRefusal(JSON.parse(JSON.stringify(refusal))), code);
  }
  assertEquals(searchRefusal("deadline", "late", "the store"), {
    refused: { code: "deadline", message: "late", waitingOn: "the store" },
  });
  // A search's answer is always an array, and never a refusal.
  for (
    const answer of [
      [],
      ["mutable://app/notes/1"],
      [["mutable://app/notes/{id}?search=dent&limit=1", { next: null }]],
      null,
      undefined,
      "refused",
      { refused: null },
      { refused: { code: "other", message: "why" } },
      { refused: { code: "engine" } },
      { refused: { code: "engine", message: "why", waitingOn: 3 } },
    ]
  ) {
    assert(!isSearchRefusal(answer), JSON.stringify(answer));
  }
});
