/**
 * Deterministic text helpers for things the middleware says aloud. No model:
 * every function here is pure string work, so voice controls stay instant.
 */

const FILLER = /^(?:hey claude[,\s]*|claude[,\s]+|ok(?:ay)?[,\s]+|so[,\s]+|please\s+|can you\s+|could you\s+|would you\s+|i want you to\s+|i'd like you to\s+|let's\s+|go ahead and\s+)+/i;

export const ANSWER_PREFIX = '[Answer to your question]';
export const STEER_PREFIX = '[User interjection while you were working]';

/** First clause of a request, filler stripped, at most `maxWords` words, no trailing punctuation. */
export function gist(text: string, maxWords = 8): string {
  let t = text.trim();
  if (t.startsWith(ANSWER_PREFIX)) {
    const m = /-> option \d+: (.+)$/.exec(t) ?? /The user said: (.+)$/.exec(t);
    t = m ? m[1]! : 'your answer';
  }
  t = t.replace(FILLER, '');
  t = t.split(/[.?!;\n]|,\s+(?:and|but|then)\s+/)[0] ?? t;
  const words = t.split(/\s+/).filter(Boolean).slice(0, maxWords);
  const out = words.join(' ').replace(/[,:;\-–—]+$/, '').trim();
  return out ? out.charAt(0).toLowerCase() + out.slice(1) : 'that';
}

const WANT = /^(?:i (?:want|need|would like|'d like) (?:you )?to\s+|i want\s+|we (?:need|want|should) to\s+|help me\s+|let's\s+|lets\s+|time to\s+|now\s+)+/i;

/** Imperative verb -> "-ing" ("build" -> "building", "fix" -> "fixing", "run" -> "running"). */
function gerund(verb: string): string {
  const v = verb.toLowerCase();
  const irregular: Record<string, string> = { run: 'running', set: 'setting', get: 'getting', put: 'putting', plan: 'planning', ship: 'shipping', stop: 'stopping', debug: 'debugging', be: 'being', see: 'seeing', make: 'making', write: 'writing', use: 'using', move: 'moving', remove: 'removing', create: 'creating', update: 'updating', change: 'changing', merge: 'merging' };
  if (irregular[v]) return irregular[v];
  if (v.endsWith('ie')) return `${v.slice(0, -2)}ying`;
  if (v.endsWith('e') && !v.endsWith('ee')) return `${v.slice(0, -1)}ing`;
  return `${v}ing`;
}

const VERBS = /^(?:add|build|change|check|clean|create|debug|delete|deploy|design|document|explain|find|fix|implement|improve|investigate|look|make|merge|migrate|move|optimi[sz]e|plan|refactor|remove|rename|review|run|scaffold|set|ship|show|speed|split|start|test|try|update|upgrade|write|get|figure|put|use|wire|hook|port|convert|install)$/i;

/**
 * The instant acknowledgement when work starts, without a model: "On it —
 * building a weather app." The user's phrasing is turned around ("I want to
 * build an app that gives me X" -> "building an app that gives you X").
 */
export function ackFallback(prompt: string): string {
  let t = prompt.trim().replace(FILLER, '').replace(WANT, '');
  const full = gist(t, 40);
  t = gist(t, 9);
  if (!t || t === 'that') return 'On it.';
  // Cut short mid-clause ("a tracker that lets you follow"): end before the clause instead.
  if (full.split(' ').length > t.split(' ').length) {
    const words = t.split(' ');
    const at = words.findIndex((w, i) => i >= 3 && /^(?:that|which|where|who|so|to|with|for|and)$/i.test(w));
    if (at > 0) t = words.slice(0, at).join(' ');
  }
  t = t.replace(/\bme\b/gi, 'you').replace(/\bmy\b/gi, 'your').replace(/\bI\b/g, 'you').replace(/\bmine\b/gi, 'yours');
  t = t.replace(/(?:\s+(?:of|to|for|the|a|an|and|or|with|in|on|at|that|which|from|by))+$/i, '');
  const [first = '', ...rest] = t.split(' ');
  // Not a request we can rephrase ("the checkout tests are flaky"): don't parrot it.
  if (!VERBS.test(first)) return 'On it — taking a look now.';
  return `On it — ${[gerund(first), ...rest].join(' ')}.`;
}

/** Sentences of plain spoken text. */
export function sentences(text: string): string[] {
  return (text.match(/[^.!?]+[.!?]+["')]*|[^.!?]+$/g) ?? []).map((s) => s.trim()).filter(Boolean);
}

export function firstSentence(text: string): string {
  return sentences(text)[0] ?? '';
}

/** Lower-cases the first letter so a sentence can follow "and" or a comma. */
export function lowerFirst(s: string): string {
  const first = s.split(/\s+/)[0] ?? '';
  // Keep "I", "I'm" and acronyms (CI, PR) as they are.
  if (!s || /^I\b/.test(s) || (first.length > 1 && first === first.toUpperCase())) return s;
  return s.charAt(0).toLowerCase() + s.slice(1);
}

const PATHISH = /[/\\{}()<>=`$]|\.\w{1,4}\b.*\.\w{1,4}\b/;

/** Plain words for a tool call, safe to say aloud (no paths, no long commands). */
export function spokenTool(name: string, args: unknown): string {
  const a = (args ?? {}) as Record<string, unknown>;
  const file = typeof a.path === 'string' ? (a.path.split(/[\\/]/).pop() ?? '') : '';
  switch (name) {
    case 'read':
      return file ? `Reading ${file}.` : 'Reading a file.';
    case 'write':
      return file ? `Writing ${file}.` : 'Writing a file.';
    case 'edit':
      return file ? `Editing ${file}.` : 'Editing a file.';
    case 'bash':
      return spokenCommand(typeof a.command === 'string' ? a.command : '');
    default:
      return `Using ${name}.`;
  }
}

/**
 * What a shell command does, in at most 8 plain words. Never the command
 * itself: commands are unreadable aloud, so they are described by kind.
 */
const COMMAND_KINDS: Array<[RegExp, string]> = [
  [/\b(?:test|tests|jest|vitest|pytest|mocha|playwright|go test|cargo test|rspec)\b/, 'Running the tests.'],
  [/\b(?:lint|eslint|prettier|ruff|flake8|black|tsc|typecheck|mypy)\b/, 'Checking the code.'],
  [/\b(?:build|vite build|webpack|make|cargo build|go build|compile)\b/, 'Running the build.'],
  [/\b(?:npm (?:i|install|ci)|pnpm (?:i|install|add)|yarn(?: add| install)?|pip3? install|uv (?:add|sync)|bundle install|cargo add|go get|npm add)\b/, 'Installing dependencies.'],
  [/^(?:git)\b/, 'Checking the git history.'],
  [/^(?:ls|find|tree|grep|rg|cat|head|tail|wc|stat)\b/, 'Looking through the files.'],
  [/^(?:mkdir|cp|mv|touch|rm|ln|chmod)\b/, 'Rearranging files.'],
  [/\b(?:dev|start|serve|preview)\b/, 'Starting the app.'],
  [/^(?:curl|wget|http)\b/, 'Making a web request.'],
];

export function spokenCommand(command: string): string {
  const c = command.trim().toLowerCase().replace(/^(?:cd \S+ && |sudo )+/, '');
  if (!c) return 'Running a command.';
  return COMMAND_KINDS.find(([re]) => re.test(c))?.[1] ?? 'Running a command.';
}

/** Shell words that mean a sentence is quoting a command (never said aloud). */
const SHELLY = /\b(?:npm|npx|pnpm|yarn|pip3?|python3?|node|git|ls|cd|grep|rg|curl|wget|make|cargo|docker|kubectl|sudo|rm|mkdir|sed|awk|chmod|tsc|bash|sh)\b|--?\w/;

/** Narration worth saying aloud, or null if it looks like code or is empty. One sentence, ≤ 20 words. */
export function spokenNarration(text: string): string | null {
  const s = firstSentence(text.replace(/\s+/g, ' '));
  if (!s || PATHISH.test(s) || SHELLY.test(s) || /```|`/.test(text)) return null;
  const words = s.split(' ');
  return words.length > 20 ? null : s;
}
