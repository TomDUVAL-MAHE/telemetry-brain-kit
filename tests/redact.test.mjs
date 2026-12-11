import assert from 'node:assert/strict';
import { test } from 'node:test';
import { redact } from '../client/lib/redact.mjs';

// Every value below is made up: none of them was ever a working key.
const FAKE = {
  anthropic: `sk-ant-api03-${'a1B2'.repeat(10)}`,
  openai: `sk-proj-${'Zx9'.repeat(10)}`,
  github: `ghp_${'q7W'.repeat(12)}`,
  githubOauth: `gho_${'r8E'.repeat(12)}`,
  githubPat: `github_pat_11AAAAAAA0${'t5Y'.repeat(10)}`,
  slack: 'xoxb-123456789012-abcdefghijkl',
  aws: 'AKIAABCDEFGHIJKLMNOP',
  jwt: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJmYWtlLXVzZXIifQ.c2lnbmF0dXJlLWZhdXNzZQ',
};

test('provider keys and signed tokens become [secret]', () => {
  for (const [name, value] of Object.entries(FAKE)) {
    const out = redact(`avant ${value} après`);
    assert.equal(out, 'avant [secret] après', name);
  }
});

test('a bearer header keeps its name and loses its value', () => {
  assert.equal(redact('curl -H "Authorization: Bearer abcDEF123456789"'), 'curl -H "Authorization: Bearer [secret]"');
});

test('password, token, secret and api key pairs lose their value, in shell, URL and JSON forms', () => {
  assert.equal(redact('DB_PASSWORD=hunter2 npm start'), 'DB_PASSWORD=[secret] npm start');
  assert.equal(redact('passwd: correct-horse'), 'passwd: [secret]');
  assert.equal(redact('https://example.test/cb?token=abc123&page=2'), 'https://example.test/cb?token=[secret]&page=2');
  assert.equal(redact("client_secret='un secret long' reste"), 'client_secret=[secret] reste');
  assert.equal(redact('api_key="k-123"'), 'api_key=[secret]');
  assert.equal(redact('{"password": "p\\"ss", "api_key":"k", "user":"sam"}'), '{"password": "[secret]", "api_key":"[secret]", "user":"sam"}');
});

test('emails become [email]', () => {
  assert.equal(redact('écris à sam.martin+tests@exemple.fr demain'), 'écris à [email] demain');
});

test('the home folder of the person becomes ~ on every system', () => {
  assert.equal(redact('lis /Users/sam/work/notes.md'), 'lis ~/work/notes.md');
  assert.equal(redact('lis /home/sam/work'), 'lis ~/work');
  assert.equal(redact('lis C:\\Users\\Sam\\work et c:/users/sam/x'), 'lis ~\\work et ~/x');
  assert.equal(redact('/opt/app/home/sam reste'), '/opt/app/home/sam reste');
});

test('ordinary text is left alone, and masking twice changes nothing', () => {
  const plain = "Non, ce n'est pas ça : relance les tests du module task-export, le secret est la patience";
  assert.equal(redact(plain), plain);
  const mixed = `token=${FAKE.github} pour sam@exemple.fr dans /Users/sam/x avec ${FAKE.jwt}`;
  const once = redact(mixed);
  assert.equal(redact(once), once);
  assert.equal(redact(null), null);
  assert.equal(redact(''), '');
});
