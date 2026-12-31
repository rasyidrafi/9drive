// WHY: Backend mirror of the Python worker input_policy table; only
// WHY: 'face.analysis' has a legitimate completed-empty result, so only it
// WHY: gets zero frames for a proven-missing source (others fail terminally).
const EMPTY_RESULT_TASKS: ReadonlySet<string> = new Set(['face.analysis'])

export type MissingSourceAction = 'empty-frames' | 'terminal-failure'

export function missingSourceAction(task: string): MissingSourceAction {
  return EMPTY_RESULT_TASKS.has(task) ? 'empty-frames' : 'terminal-failure'
}
