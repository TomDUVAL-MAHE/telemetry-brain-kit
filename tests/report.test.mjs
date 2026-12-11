import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, test } from 'node:test';
import { bootstrap } from '../client/lib/bootstrap.mjs';
import { catchUp, readCards } from '../client/lib/store.mjs';
import { buildReportData, renderReport, writeReport } from '../report/render.mjs';
import { makeSandbox } from './helpers/sandbox.mjs';
import { writeSampleSessions } from './helpers/sample-data.mjs';
import { TranscriptBuilder } from './helpers/transcript.mjs';

let sandbox;
beforeEach(() => {
  sandbox = makeSandbox();
  sandbox.use();
});
afterEach(() => sandbox.cleanup());

function embeddedData(html) {
  const match = /<script id="report-data" type="application\/json">([\s\S]*?)<\/script>/.exec(html);
  assert.ok(match, 'data block not found');
  return JSON.parse(match[1]);
}

test('the page is one file that loads nothing from anywhere', () => {
  const { settings } = bootstrap();
  writeSampleSessions(sandbox.projectsDir, { days: 30 });
  catchUp({ settings });
  const html = readFileSync(writeReport(), 'utf8');

  assert.ok(!/https?:|\/\/[a-z]/i.test(html), 'the page mentions a remote address');
  assert.ok(!/<link\b|<img\b|<iframe\b|@import|url\(|\bsrc\s*=/i.test(html), 'the page references an outside resource');
  assert.match(html, /Content-Security-Policy" content="default-src 'none'/);
  assert.match(html, /<html lang="fr">/);
  assert.ok(!html.includes('—'));
});

test('the page carries the same aggregate as the cards, for each period', () => {
  const { settings } = bootstrap();
  writeSampleSessions(sandbox.projectsDir, { days: 30 });
  catchUp({ settings });
  const data = embeddedData(renderReport(buildReportData()));

  assert.deepEqual(Object.keys(data.windows).sort(), ['30', '7', '90', 'all']);
  assert.equal(data.windows.all.summary.totals.sessions, readCards().length);
  assert.equal(data.windows['7'].summary.by_day.length, 7);
  assert.ok(data.windows['7'].summary.totals.sessions < data.windows['30'].summary.totals.sessions);
  assert.equal(data.windows['30'].summary.totals.sessions, data.windows.all.summary.totals.sessions);
  assert.ok(data.windows.all.sessions.length <= 60);
  assert.ok(!JSON.stringify(data).includes(sandbox.home));
});

test('prompt text cannot break out of the data block', () => {
  const settings = { ...bootstrap().settings, prompt_excerpts: 'short' };
  const b = new TranscriptBuilder({ sessionId: 'session-inject', start: new Date(Date.now() - 3600 * 1000).toISOString() });
  b.human('Non, pas ça </script><script>document.title="pwned"</script> encore').wait(5).response();
  b.writeTo(sandbox.projectsDir);
  catchUp({ settings });
  const html = renderReport(buildReportData());

  assert.equal(html.split('</script>').length, 3);
  assert.ok(embeddedData(html).windows.all.sessions[0].subject.includes('</script>'));
});

test('an empty installation still gets a readable page', () => {
  bootstrap();
  const data = embeddedData(readFileSync(writeReport(), 'utf8'));
  assert.equal(data.windows['7'].summary.totals.sessions, 0);
  assert.equal(data.machine, null);
});
