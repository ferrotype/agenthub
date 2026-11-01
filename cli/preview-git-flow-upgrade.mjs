/** Audit saved flows and print a reviewable proposal. Never rewrites definitions or active runs. */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const builtins = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../flows');
export function previewGitFlowUpgrade(flow) {
  const oldReview = flow.steps?.find(s => s.evidence?.role);
  if (!oldReview) return { id: flow.id, needsUpgrade: false };
  const family = flow.steps.some(s => s.id === 'plan-review') ? 'plan-implement-review' : 'implement-review';
  const template = JSON.parse(fs.readFileSync(path.join(builtins, `${family}.json`), 'utf8'));
  if (oldReview.evidence.role !== 'implementer' || !flow.roles?.reviewer || (family === 'plan-implement-review' && !flow.roles?.planner)) {
    return { id: flow.id, needsUpgrade: true, proposal: null, note: 'Custom roles: opt into flow.git and step.git and move repair prompts into step.retry manually. Source evidence is no longer supported.' };
  }
  return { id: flow.id, needsUpgrade: true, note: `Proposal uses the current ${family} steps and checks, retaining your name, description, parameter defaults and role labels. Compare your custom prompts and routes before saving. Existing runs keep their original definition.`, previous: flow,
    proposal: { ...template, id: flow.id, name: flow.name, description: flow.description, roles: flow.roles, params: { ...template.params, ...flow.params }, hold: flow.hold } };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const file = process.argv[2];
  if (!file) { console.error('Usage: node cli/preview-git-flow-upgrade.mjs <flow.json or saved-flows directory>'); process.exitCode = 1; }
  else {
    const files = fs.statSync(file).isDirectory() ? fs.readdirSync(file).filter(n => n.endsWith('.json')).map(n => path.join(file, n)) : [file];
    console.log(JSON.stringify(files.map(f => ({ file: path.resolve(f), ...previewGitFlowUpgrade(JSON.parse(fs.readFileSync(f, 'utf8'))) })), null, 2));
  }
}
