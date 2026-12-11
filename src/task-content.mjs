import { markdownFenceMarker } from './project.mjs';

const progressMarker = /^ {0,3}(?:#{4,6}[ \t]+)?Прогресс:[ \t]*$/u;
const contractBoundary = /^ {0,3}(?:#{1,6}[ \t]+|(?:Результат|Готово,?[ \t]+когда|Критерии(?:[ \t]+(?:приёмки|приемки|готовности))?|Подход(?:[ \t]+[^:]+)?|Result|Acceptance[ \t]+criteria|Approach(?:[ \t]+[^:]+)?):)/iu;

/** Task edits and verification use the same boundary. A heading or a named
 * criterion resumes the contract, whereas fenced examples belong to the
 * surrounding section. Each progress marker starts its own journal entry.
 */
export function splitTaskContent(text) {
  const retained = [];
  const entries = [];
  let section = retained;
  let fence = null;
  for (const line of text.split(/\r?\n/u)) {
    const marker = markdownFenceMarker(line);
    if (fence) {
      if (marker && marker[0] === fence[0] && marker.length >= fence.length && /^(`+|~+)$/u.test(line.trim())) fence = null;
    } else if (marker) fence = marker;
    else if (progressMarker.test(line)) {
      section = [];
      entries.push(section);
    } else if (section !== retained && contractBoundary.test(line)) section = retained;
    section.push(line);
  }
  return {
    contract: retained.join('\n').trim(),
    journal: entries.map(entry => entry.join('\n').trimEnd()),
    openFence: Boolean(fence),
  };
}
