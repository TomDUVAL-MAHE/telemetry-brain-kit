// A backslash escapes only a shell-special character or whitespace. Before a letter or a dot it
// stays literal, so Windows paths such as `C:\work\app` or `node_modules\.bin\jest` survive.
const ESCAPABLE = /[\s\\'"`$;&|()<>#*?[\]{}!]/;
const ESCAPABLE_IN_DOUBLE = /["\\$`\n]/;

function escapes(text, i, quote) {
  const next = text[i + 1];
  if (next === undefined) return false;
  return quote === '"' ? ESCAPABLE_IN_DOUBLE.test(next) : ESCAPABLE.test(next);
}

export function splitSegments(command) {
  const text = typeof command === 'string' ? command : '';
  const segments = [];
  const push = (from, to) => {
    while (from < to && /\s/.test(text[from])) from++;
    while (to > from && /\s/.test(text[to - 1])) to--;
    if (to > from) segments.push({ start: from, end: to, text: text.slice(from, to) });
  };
  let segStart = 0;
  let quote = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote === "'") {
      if (c === "'") quote = null;
      continue;
    }
    if (c === '\\' && escapes(text, i, quote)) {
      i++;
      continue;
    }
    if (quote === '"') {
      if (c === '"') quote = null;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      continue;
    }
    if (c === '#' && (i === 0 || /[\s;&|()]/.test(text[i - 1]))) {
      push(segStart, i);
      const nl = text.indexOf('\n', i);
      if (nl === -1) {
        segStart = text.length;
        break;
      }
      segStart = nl;
      i = nl - 1;
      continue;
    }
    let length = 0;
    if (c === '\n' || c === ';' || c === '(' || c === ')') length = 1;
    else if (c === '|') {
      if (text[i - 1] === '>') continue;
      length = text[i + 1] === '|' || text[i + 1] === '&' ? 2 : 1;
    } else if (c === '&') {
      if (text[i - 1] === '>' || text[i - 1] === '<' || text[i + 1] === '>') continue;
      length = text[i + 1] === '&' ? 2 : 1;
    }
    if (!length) continue;
    push(segStart, i);
    segStart = i + length;
    i += length - 1;
  }
  push(segStart, text.length);
  return segments;
}

const isRedirectStart = (text, i) => text[i] === '>' || text[i] === '<' || (text[i] === '&' && text[i + 1] === '>');

function readWord(text, i) {
  let word = '';
  let quoted = false;
  let quote = null;
  for (; i < text.length; i++) {
    const c = text[i];
    if (quote === "'") {
      if (c === "'") quote = null;
      else word += c;
      continue;
    }
    if (c === '\\' && escapes(text, i, quote)) {
      if (text[i + 1] !== '\n') word += text[i + 1];
      i++;
      continue;
    }
    if (quote === '"') {
      if (c === '"') quote = null;
      else word += c;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      quoted = true;
      continue;
    }
    if (/\s/.test(c) || isRedirectStart(text, i)) break;
    word += c;
  }
  return { word, quoted, end: i };
}

function skipRedirect(text, i) {
  if (text[i] === '&') i++;
  while (text[i] === '>' || text[i] === '<') i++;
  if (text[i] === '&' || text[i] === '|') i++;
  while (i < text.length && /\s/.test(text[i])) i++;
  if (i < text.length && !isRedirectStart(text, i)) i = readWord(text, i).end;
  return i;
}

export function splitWords(segmentText) {
  const text = typeof segmentText === 'string' ? segmentText : '';
  const words = [];
  let i = 0;
  while (i < text.length) {
    if (/\s/.test(text[i])) {
      i++;
      continue;
    }
    if (isRedirectStart(text, i)) {
      i = skipRedirect(text, i);
      continue;
    }
    const { word, quoted, end } = readWord(text, i);
    i = end;
    if (!quoted && /^(\d+|\*)$/.test(word) && isRedirectStart(text, i)) {
      i = skipRedirect(text, i);
      continue;
    }
    if (word || quoted) words.push(word);
  }
  return words;
}
