import { currentLocale, t } from './i18n'
import type { ActivityEntry } from './types'

export function formatTimestamp(value?: string, timeOnly = false) {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return timeOnly
    ? date.toLocaleTimeString(currentLocale())
    : date.toLocaleString(currentLocale())
}

function count(value: unknown) {
  return typeof value === 'number' ? value.toLocaleString(currentLocale()) : '—'
}

export function activityCopy(entry: ActivityEntry): { title: string; detail?: string } {
  const context = entry.context ?? {}
  switch (entry.title) {
    case 'Config loaded':
    case 'Config saved':
      return {
        title: t(entry.title === 'Config loaded' ? 'activityConfigLoaded' : 'activityConfigSaved'),
        detail: entry.context && t('activityRuleCount').replace('{count}', count(context.count)),
      }
    case 'Rule deleted':
      return { title: t('activityRuleDeleted') }
    case 'Rules reordered':
      return { title: t('activityRulesReordered') }
    case 'Automation toggled':
      return { title: t(context.enabled === true ? 'automationEnabled' : 'automationDisabled') }
    case 'Process state changed':
      return {
        title: t('activityProcessChanged'),
        detail: entry.context && t('activityProcessCounts').replace('{changes}', count(context.changes)).replace('{running}', count(context.running)),
      }
    case 'Focus state changed':
      return {
        title: t('activityFocusChanged'),
        detail: [context.app, context.window].filter((value): value is string => typeof value === 'string' && Boolean(value)).join(' · ') || t('noForeground'),
      }
    case 'Scheduler recomputed': {
      const name = typeof context.name === 'string' ? context.name : ''
      const detail = context.source === 'rule' ? [t('activeRule'), name].filter(Boolean).join(' · ')
        : context.source === 'baseline' ? t('activeBaseline')
        : context.enabled === false ? t('automationDisabled')
        : t('activityNoMatch')
      return { title: t('activityRecomputed'), detail }
    }
    case 'Automation yielded control':
      return {
        title: t('activityYielded'),
        detail: entry.context && t('activityHeld').replace('{count}', count(context.count)),
      }
    case 'Action apply failed':
      return { title: t('activityActionFailed') }
    default:
      return entry.kind === 'error' ? { title: t('activityOperationFailed') } : entry
  }
}
