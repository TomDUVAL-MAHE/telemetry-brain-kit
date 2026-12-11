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

test('a secret said in a French or English sentence loses its value, and only that word', () => {
  assert.equal(redact('le mot de passe est hunter2 pour la base'), 'le mot de passe est [secret] pour la base');
  assert.equal(redact('Mot de passe : azerty123'), 'Mot de passe : [secret]');
  assert.equal(redact("le mdp c'est Soleil42 voilà"), "le mdp c'est [secret] voilà");
  assert.equal(redact('mdp=s3cr3t'), 'mdp=[secret]');
  assert.equal(redact('la clé : k-123-abc et la suite'), 'la clé : [secret] et la suite');
  assert.equal(redact('la cle est k-123-abc'), 'la cle est [secret]');
  assert.equal(redact('le jeton c’est tk_998877'), 'le jeton c’est [secret]');
  assert.equal(redact('le code = 4821, merci'), 'le code = [secret], merci');
  assert.equal(redact('le code est 0000'), 'le code est [secret]');
  assert.equal(redact('the password is hunter2 now'), 'the password is [secret] now');
  assert.equal(redact('mdp : « deux mots »'), 'mdp : [secret]');
});

test('the sentence forms leave other words alone and mask the same way twice', () => {
  for (const plain of ['relis le code source', 'déclé est un mot inventé', 'les codes sont rangés', 'barcode: 1234 reste', 'le passe est libre']) {
    assert.equal(redact(plain), plain);
  }
  const once = redact("mon mot de passe est hunter2, la clé c'est k-1a2b3 et password is p4ss");
  assert.equal(once, "mon mot de passe est [secret], la clé c'est [secret] et password is [secret]");
  assert.equal(redact(once), once);
});

test('code, clé and jeton in an ordinary sentence stay as they are when the value does not look like a secret', () => {
  for (const plain of [
    'status code: 404',
    'le code est cassé',
    'Le code est prêt, relance les tests',
    'la clé : primaire de la table',
    'la clé est absente du fichier',
    'le jeton est expiré',
    'exit code = 1',
    'Error code: ERR_CONNECTION_REFUSED',
  ]) {
    assert.equal(redact(plain), plain);
  }
});

test('code, clé and jeton still lose a value that looks like a secret', () => {
  assert.equal(redact('le code est 482193'), 'le code est [secret]');
  assert.equal(redact('la clé : Ab12cd34'), 'la clé : [secret]');
  assert.equal(redact('le jeton est tk_998877 pour demain'), 'le jeton est [secret] pour demain');
  assert.equal(redact('la clé : un$mot#rare'), 'la clé : [secret]');
});

test('mot de passe, mdp and password stay masked whatever the value', () => {
  assert.equal(redact('le mot de passe est soleil'), 'le mot de passe est [secret]');
  assert.equal(redact('mdp : abc'), 'mdp : [secret]');
  assert.equal(redact('the password is short'), 'the password is [secret]');
});

test('a password, token or key said in an English sentence loses its value', () => {
  assert.equal(redact('Password is: hunter2'), 'Password is: [secret]');
  assert.equal(redact('The password is: hunter2 now'), 'The password is: [secret] now');
  assert.equal(redact('my token is ghx9as8d7f6g5h4j'), 'my token is [secret]');
  assert.equal(redact('the api key is a1b2c3d4e5f6'), 'the api key is [secret]');
  assert.equal(redact('my key is AbC123xyz987'), 'my key is [secret]');
  for (const plain of ['the key is missing', 'the token is expired', 'a monkey is 123456 here']) assert.equal(redact(plain), plain);
});

test('a password named with what it opens, or after a filler word, loses its value', () => {
  assert.equal(redact('le mot de passe du wifi est Bonjour2024'), 'le mot de passe du wifi est [secret]');
  assert.equal(redact("le mdp de la box c'est azerty, merci"), "le mdp de la box c'est [secret], merci");
  assert.equal(redact("le mot de passe c'est bien hunter2"), "le mot de passe c'est bien [secret]");
});

test('more provider keys and pwd pairs become [secret]', () => {
  // Made up, like every value of this file.
  assert.equal(redact(`use sk_live_${'51HxYz'.repeat(4)} now`), 'use [secret] now');
  assert.equal(redact(`sk_test_${'Ab1'.repeat(6)}`), '[secret]');
  assert.equal(redact(`rk_live_${'Cd2'.repeat(6)}`), '[secret]');
  assert.equal(redact(`AIza${'SyD-12345'.repeat(4)}`), '[secret]');
  assert.equal(redact(`glpat-${'abcde12345'.repeat(2)}`), '[secret]');
  assert.equal(redact('pwd=hunter2 et DB_PWD: s3cret'), 'pwd=[secret] et DB_PWD: [secret]');
});

test('a date or a file path after code, clé or jeton is not a secret', () => {
  for (const plain of ['code: src/app/main.ts', 'code: 2024-12-11', 'le code est dans ./lib/v2/main.mjs', 'la clé : /etc/ssl/key1.pem']) {
    assert.equal(redact(plain), plain);
  }
  assert.equal(redact('code: 1234'), 'code: [secret]');
  assert.equal(redact('la clé : ab/cd+ef12=='), 'la clé : [secret]');
});

test('a home folder whose account name has spaces becomes ~ whole', () => {
  assert.equal(redact('C:\\Users\\Jean Dupont\\x'), '~\\x');
  assert.equal(redact('cd /Users/Jean Dupont/x'), 'cd ~/x');
  assert.equal(redact('ls /home/Jean Paul Dupont/src'), 'ls ~/src');
  assert.equal(redact('/Users/tom et /Users/bob/x'), '~ et ~/x');
  assert.equal(redact('regarde /home/tom/projet'), 'regarde ~/projet');
});

test('every new form masks the same way twice', () => {
  for (const text of [
    'Password is: hunter2', 'my token is ghx9as8d7f6g5h4j', 'le mot de passe du wifi est Bonjour2024',
    "le mot de passe c'est bien hunter2", 'pwd=hunter2', 'C:\\Users\\Jean Dupont\\x', 'code: src/app/main.ts',
  ]) {
    const once = redact(text);
    assert.equal(redact(once), once, text);
  }
});
