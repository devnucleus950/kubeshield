// `npm run fixtures:gen`: (re)writes packages/correlation/fixtures/*.json.
import { writeFile } from 'node:fs/promises';
import { FIXTURES_DIR, generateAll } from './fixtures.js';

for (const [file, text] of await generateAll()) {
  await writeFile(`${FIXTURES_DIR}/${file}`, text);
  const f = JSON.parse(text) as { events: unknown[]; detections: { rule_id: string; stage: string; score: number }[] };
  console.log(`${file}: ${f.events.length} events, ${f.detections.length} detections`);
  for (const d of f.detections) console.log(`  ${d.rule_id.padEnd(10)} ${d.stage.padEnd(20)} ${d.score}`);
}
