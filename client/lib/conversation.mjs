// Patterns are matched on lowercased text with accents removed, because `\b` only knows
// ASCII letters: "demandé" or "ça" would otherwise never sit on a word boundary.
// Each correction falls in the first family, in this order, whose wording it matches. The
// names are part of the instincts file (docs/instincts-schema.md): never rename one.
const CORRECTION_FAMILIES = [
  ['already_said', [
    /\bje (t'ai|vous ai|t ai|te l'ai|vous l'ai|t'avais|vous avais|te l'avais) (deja )?(dit|demande|precise)\b/,
    /\bi (said|told you|already (said|told|asked))\b/,
    /\byou (forgot|ignored)\b/,
  ]],
  ['misunderstood', [
    /\b(tu as|t'as|vous avez) mal (compris|lu|fait)\b/,
    /\bmal compris\b/,
    /\b(tu t'es|vous vous etes) trompe/,
    /\byou (misunderstood|misread)\b/,
  ]],
  ['not_what_i_asked', [
    /\b(ce n'est|c'est|c est) pas (ca|ce que|bon|correct|juste)\b/,
    /\bje n'ai (pas|jamais) demande\b/,
    /\bnot what i (asked|meant|wanted|said)\b/,
  ]],
  ['still_failing', [
    /\btoujours pas\b/,
    /\bencore (faux|casse|rate|la meme erreur|le meme probleme)\b/,
    /\b(marche|fonctionne|compile) (pas|plus)\b/,
    /\bstill (not|broken|failing|wrong|doesn'?t|does not)\b/,
    /\b(doesn'?t|does not|didn'?t|did not) work\b/,
    /\byou broke\b/,
  ]],
  ['undo', [
    /\b(annule|defais) (ca|ce|ta|tes|la|le|les)\b/,
    /\breviens? en arriere\b/,
    /\b(revert|undo) (that|this|it|your)\b/,
  ]],
  ['wrong', [
    /\bc'est faux\b/,
    /\bthat'?s (not|wrong|incorrect)\b/,
  ]],
  ['flat_no', [
    /^(non|nan|nope|no)\b(?!-\w)(?! ?(problem|worries|souci))/,
    /^pas du tout\b/,
    /\bpas (ca|cela)\b/,
  ]],
];

export const CORRECTION_FAMILY_NAMES = CORRECTION_FAMILIES.map(([name]) => name);

const VALIDATION_PATTERNS = [
  /\b(merci|parfait|nickel|impeccable|genial|excellent|bravo)\b/,
  /\b(c'est|c est) (bon|parfait|top|tres bien)\b/,
  /\bca (marche|fonctionne)\b(?! (pas|plus))/,
  /\bbien joue\b/,
  /^(ok|oui|top|super|d'accord|vas-y|go)\b/,
  /\b(thanks|thank you|perfect|awesome|lgtm|well done|nice work|good job)\b/,
  /\b(looks|sounds) (good|great)\b/,
  /\b(it|that) works\b/,
  /^(okay|yes|yep|great|go ahead)\b/,
];

const REPHRASE_PATTERNS = [
  /\b(je reformule|autrement dit|en d'autres termes|je voulais dire|ce que je veux dire|plus precisement)\b/,
  /\b(let me rephrase|in other words|what i meant|i meant|to be clear|to clarify|more precisely)\b/,
];

const VERIFICATION_PATTERNS = [
  /\b(tests?|teste|tester|verifi\w+|criteres?|valide|valider|preuve|attendu|lint|build)\b/,
  /\bdoit (passer|afficher|retourner|renvoyer|repondre|donner|rester)\b/,
  /\b(fini|termine|reussi) quand\b/,
  /\b(verify|check that|expected|acceptance|assert|criteria|criterion)\b/,
  /\b(should|must) (pass|return|print|show|output|fail|stay)\b/,
  /\bdone when\b/,
];

const REPHRASE_SIMILARITY = 0.6;
const MIN_SIGNIFICANT_WORDS = 4;

function normalize(text) {
  return String(text).normalize('NFD').replace(/\p{M}+/gu, '').toLowerCase().replace(/[\u2018\u2019]/g, "'").replace(/\s+/g, ' ').trim();
}

function matchesAny(patterns, text) {
  return patterns.some(pattern => pattern.test(text));
}

function significantWords(text) {
  return new Set(normalize(text).split(/[^\p{L}\p{N}]+/u).filter(word => word.length >= 4));
}

// Whether `similarity()` can judge a text at all: shorter ones always score 0.
export function isComparable(text) {
  return significantWords(text).size >= MIN_SIGNIFICANT_WORDS;
}

export function similarity(a, b) {
  const wa = significantWords(a);
  const wb = significantWords(b);
  if (wa.size < MIN_SIGNIFICANT_WORDS || wb.size < MIN_SIGNIFICANT_WORDS) return 0;
  let shared = 0;
  for (const word of wa) if (wb.has(word)) shared++;
  return shared / (wa.size + wb.size - shared);
}

function correctionFamily(normalized) {
  const found = CORRECTION_FAMILIES.find(([, patterns]) => matchesAny(patterns, normalized));
  return found ? found[0] : null;
}

export function classifyPrompt(text, previousText = null) {
  const t = normalize(text);
  const family = correctionFamily(t);
  const correction = family !== null;
  const rephrasing = matchesAny(REPHRASE_PATTERNS, t)
    || (previousText !== null && similarity(text, previousText) >= REPHRASE_SIMILARITY);
  const validation = !correction && matchesAny(VALIDATION_PATTERNS, t);
  return { correction, rephrasing, validation, family };
}

export function hasVerificationCriterion(text) {
  return matchesAny(VERIFICATION_PATTERNS, normalize(text));
}

export function excerpt(text, maxChars = 120) {
  const clean = String(text).replace(/\s+/g, ' ').trim();
  return clean.length > maxChars ? clean.slice(0, maxChars - 1) + '…' : clean;
}
