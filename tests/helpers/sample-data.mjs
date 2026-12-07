import { TranscriptBuilder } from './transcript.mjs';

const PROJECTS = ['/home/sam/work/shop-api', '/home/sam/work/web-front', '/home/sam/work/design-tokens'];
const PROMPTS = [
  'Ajoute un filtre par date à la liste des commandes, les tests doivent passer',
  'Corrige le calcul du total hors taxes',
  'Lance les tests du module de facturation et corrige ce qui casse',
  'Explique-moi ce que fait ce composant',
  'Prépare la note de version',
];
const FOLLOW_UPS = ["Non, ce n'est pas ça, je t'ai demandé un filtre par mois", 'Parfait, merci', 'Et ajoute un test pour le cas vide', "That's not what I asked, revert that"];

// A made-up month of work, deterministic so the same input always gives the same page.
export function writeSampleSessions(projectsDir, { days = 30, now = Date.now() } = {}) {
  let seed = 7;
  const next = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const files = [];
  for (let d = days - 1; d >= 0; d--) {
    const sessions = d % 7 === 5 || d % 7 === 6 ? 0 : 1 + Math.floor(next() * 3);
    for (let s = 0; s < sessions; s++) {
      const start = new Date(now - d * 24 * 3600 * 1000 - (6 - 2 * s) * 3600 * 1000 - 3600 * 1000);
      const b = new TranscriptBuilder({
        sessionId: `session-sample-${String(d).padStart(2, '0')}-${s}`,
        cwd: PROJECTS[Math.floor(next() * PROJECTS.length)],
        entrypoint: next() > 0.5 ? 'claude-desktop' : 'cli',
        start: start.toISOString(),
      });
      const turns = 2 + Math.floor(next() * 5);
      for (let t = 0; t < turns; t++) {
        b.human(t === 0 ? PROMPTS[Math.floor(next() * PROMPTS.length)] : FOLLOW_UPS[Math.floor(next() * FOLLOW_UPS.length)]);
        const steps = 1 + Math.floor(next() * 4);
        for (let k = 0; k < steps; k++) {
          const id = `tool-${d}-${s}-${t}-${k}`;
          const tool = [
            { name: 'Read', input: { file_path: `${b.cwd}/src/orders.js` } },
            { name: 'Bash', input: { command: 'node --test' } },
            { name: 'Edit', input: { file_path: `${b.cwd}/src/orders.js` } },
            { name: 'mcp__tracker__get_issue', input: {} },
            { name: 'Skill', input: { skill: 'capture' } },
          ][Math.floor(next() * 5)];
          b.wait(20 + Math.floor(next() * 90)).response({
            model: next() > 0.8 ? 'claude-test-small' : 'claude-test-large',
            usage: { input_tokens: 800, output_tokens: 300 + Math.floor(next() * 900), cache_read_input_tokens: 20000 + 9000 * t + 4000 * k, cache_creation_input_tokens: 1500 },
            tools: [{ id, ...tool }],
          });
          b.wait(3).toolResult(id, { error: next() > 0.9 });
        }
        b.wait(30 + Math.floor(next() * 600));
      }
      if (next() > 0.85) b.compaction({ pre: 170000 });
      files.push(b.writeTo(projectsDir));
    }
  }
  return files;
}
