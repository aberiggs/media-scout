export const statusLabels: Record<string, string> = {
  queued: 'Queued',
  running: 'Searching',
  matched: 'Matched',
  'no-match': 'No match',
  'needs-input': 'Needs input',
  'budget-exhausted': 'Limit reached',
  failed: 'Failed',
  interrupted: 'Interrupted',
  submitted: 'Submitted',
  rejected: 'Rejected',
  uncertain: 'Uncertain',
  deferred: 'Deferred',
  'dry-run': 'Dry run',
  partial: 'Partial',
  'not-attempted': 'Not attempted',
  prepared: 'Prepared',
  sending: 'Sending',
}
export const statusLabel = (value: string) => statusLabels[value] ?? value.replace(/-/g, ' ')
export const sourceLabel = (value: string) => value === 'automation' ? 'Automation' : value === 'arr' ? 'Arr' : value === 'acquisition' ? 'Acquisition' : 'Manual search'