// Masks secrets and personal details in any text taken from a prompt or a session log before
// it is written to disk. A masked value becomes a readable token, so a cited prompt still
// makes sense. Running it twice gives the same text.

const SECRET = '[secret]';
const EMAIL = '[email]';

const KEY_NAME = String.raw`[\w.-]*?(?:password|passwd|pwd|token|secret|api[_-]?key|apikey)\w*`;
// Said in a sentence: « le mot de passe est … », « mdp : … », « la clé c'est … », "password is: …".
// Only the next word is masked, after a filler such as « bien ». `\b` does not see the end of
// « clé », hence the lookarounds.
const SAID_AS = String.raw`(?:\s*[:=]\s*|\s+(?:est|c['’]est|is)(?:\s*[:=]\s*|\s+)(?:(?:bien|juste|toujours)\s+)?)`;
// « le mot de passe du wifi est … »: up to three words name what the password opens.
const OF_WHAT = String.raw`(?:\s+(?:du|des|de\s+la|de\s+l['’]|de|d['’])\s*[\p{L}\d_.-]+(?:\s+[\p{L}\d_.-]+){0,2})?`;
const SPOKEN_PASSWORD = String.raw`(?<![\p{L}\d_])((?:mot\s+de\s+passe|mdp|password)${OF_WHAT}${SAID_AS})`;
// « code », « clé », « jeton », "token" and "key" also name ordinary things (« status code: 404 »,
// « le code est cassé », "the key is missing"): their value is masked only when it looks like a secret.
const SPOKEN_KEY = String.raw`(?<![\p{L}\d_])((?:cl[ée]|jeton|code|token|(?:api\s+)?key)${SAID_AS})`;
const SPOKEN_VALUE = String.raw`(?:"[^"]*"|'[^']*'|«[^»]*»|[^\s"'«&,;]+)`;

// A date or a file path is not a secret, even with digits and slashes in it.
const DATE = /^\d{4}-\d{2}-\d{2}(?:[T ][\d:.]+Z?)?$/;
const FILE_PATH = /^(?:~|\.{1,2})?[\\/]?[\w.-]+(?:[\\/][\w.-]+)*\.[A-Za-z]{1,5}$|^(?:~|\.{1,2})?[\\/][\w.-]+(?:[\\/][\w.-]+)+[\\/]?$/;

// Four digits or more (a PIN), or six characters or more mixing a digit, or a rare symbol,
// with other characters.
function looksSecret(value) {
  const v = value.replace(/^["'«]\s*|\s*["'»]$/g, '').replace(/[.!?)]+$/, '');
  if (/^\d{4,}$/.test(v)) return true;
  if (DATE.test(v) || (/[\\/]/.test(v) && FILE_PATH.test(v))) return false;
  if (v.length < 6) return false;
  return (/\d/.test(v) && /\D/.test(v)) || /[!@#$%^&*+=/?~]/.test(v);
}

const RULES = [
  // Signed web tokens: header and payload are base64url JSON, both start with `eyJ`.
  [/\beyJ[\w-]{5,}\.eyJ[\w-]{5,}\.[\w-]*/g, SECRET],
  [/\b(Bearer)\s+[\w.~+/-]{8,}=*/gi, `$1 ${SECRET}`],
  [/\bsk-(?:ant-)?[\w-]{20,}/g, SECRET],
  [/\bgh[opusr]_[A-Za-z0-9]{20,}/g, SECRET],
  [/\bgithub_pat_\w{20,}/g, SECRET],
  [/\bxox[abprs]-[\w-]{10,}/g, SECRET],
  [/\b[sr]k_(?:live|test)_[A-Za-z0-9]{10,}/g, SECRET],
  [/\bAIza[\w-]{30,}/g, SECRET],
  [/\bglpat-[\w-]{20,}/g, SECRET],
  [/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, SECRET],
  [new RegExp(String.raw`("${KEY_NAME}"\s*:\s*")(?:[^"\\]|\\.)*"`, 'gi'), `$1${SECRET}"`],
  [new RegExp(String.raw`\b(${KEY_NAME}\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s"'&,;]+)`, 'gi'), `$1${SECRET}`],
  [new RegExp(String.raw`${SPOKEN_PASSWORD}${SPOKEN_VALUE}`, 'giu'), `$1${SECRET}`],
  [new RegExp(String.raw`${SPOKEN_KEY}(${SPOKEN_VALUE})`, 'giu'), (match, said, value) => (looksSecret(value) ? said + SECRET : match)],
  [/\b[\w.%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}\b/g, EMAIL],
  // The home folder of the person carries their account name: it becomes `~`. A name with
  // spaces (« Jean Dupont ») is taken whole when a separator follows its last word.
  [/(?<![\w.~-])\/(?:Users|home)\/[^/\s"'`<>]+(?:(?: [^/\s"'`<>]+){1,2}(?=\/))?/g, '~'],
  [/\b[A-Za-z]:[\\/]Users[\\/][^\\/\s"'`<>]+(?:(?: [^\\/\s"'`<>]+){1,2}(?=[\\/]))?/gi, '~'],
];

export function redact(text) {
  if (typeof text !== 'string' || !text) return text;
  return RULES.reduce((out, [pattern, replacement]) => out.replace(pattern, replacement), text);
}
