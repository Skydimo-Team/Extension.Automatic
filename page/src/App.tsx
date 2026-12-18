import {
  Badge,
  Alert,
  Box,
  Button,
  Checkbox,
  Dialog,
  Flex,
  Grid,
  GridItem,
  Heading,
  HStack,
  Portal,
  Separator,
  SimpleGrid,
  Stack,
  Text,
  VStack,
  Card,
} from '@chakra-ui/react'
import { startTransition, useEffect, useEffectEvent, useRef, useState } from 'react'
import { bridge } from './bridge'
import { normalizeActions, normalizeConfig } from './config'
import { isConfigSnapshot, matchingMutation, normalizeSkippedActions } from './scheduler'
import { t, useLocale } from './i18n'
import { activityCopy, formatTimestamp } from './activity'
import { RuleEditorDrawer, type EditorState } from './components/RuleEditorDrawer'
import { SchedulerFeedback } from './components/SchedulerFeedback'
import type {
  AudioSource,
  ActivityEntry,
  BridgeEvent,
  BridgeStatus,
  RuleConfig,
  SchedulerStatePayload,
  SnapshotPayload,
  ScopeAction,
  ScopeOption,
  SystemStatePayload,
} from './types'
import {
  cloneData,
  createEmptyRule,
  EMPTY_SCHEDULER_STATE,
  EMPTY_SNAPSHOT,
  EMPTY_SYSTEM_STATE,
} from './types'

function flattenScopeOptions(devices: typeof EMPTY_SNAPSHOT.devices): ScopeOption[] {
  const options: ScopeOption[] = [{ key: 'all-devices', label: t('allDevices'), scope: { port: '', all_devices: true } }]

  for (const device of devices) {
    const outputs = Array.isArray(device.outputs) ? device.outputs : []
    options.push({
      key: `${device.port}::device`,
      label: device.name,
      scope: { port: device.port },
      collapsedOutputId: outputs.length === 1 ? outputs[0].id : undefined,
    })

    for (const output of outputs) {
      const segments = Array.isArray(output.segments) ? output.segments : []
      if (outputs.length > 1) {
        options.push({
          key: `${device.port}::${output.id}`,
          label: `${device.name} / ${output.name}`,
          scope: { port: device.port, output_id: output.id },
        })
      }

      for (const segment of segments) {
        options.push({
          key: `${device.port}::${output.id}::${segment.id}`,
          label: outputs.length === 1
            ? `${device.name} / ${segment.name}`
            : `${device.name} / ${output.name} / ${segment.name}`,
          scope: {
            port: device.port,
            output_id: output.id,
            segment_id: segment.id,
          },
        })
      }
    }
  }

  return options
}

function normalizeSnapshot(snapshot?: Partial<SnapshotPayload>): SnapshotPayload {
  return {
    config: normalizeConfig(snapshot?.config),
    devices: Array.isArray(snapshot?.devices)
      ? snapshot.devices
          .filter((device) => device && typeof device === 'object')
          .map((device) => {
            const value = device as SnapshotPayload['devices'][number]
            const outputs = Array.isArray(value.outputs) ? value.outputs : []
            return {
              ...value,
              outputs: outputs.map((output) => ({
                ...output,
                segments: Array.isArray(output.segments) ? output.segments : [],
              })),
            }
          })
      : [],
    effects: Array.isArray(snapshot?.effects)
      ? snapshot.effects
          .filter((effect) => effect && typeof effect === 'object')
          .map((effect) => ({
            ...effect,
            params: Array.isArray(effect.params) ? effect.params : [],
          }))
      : [],
  }
}

function normalizeProcessApps(
  apps: unknown,
): SystemStatePayload['process']['apps'] {
  if (!Array.isArray(apps)) {
    return []
  }

  return apps
    .filter((app) => app && typeof app === 'object')
    .map((app) => {
      const value = app as Partial<SystemStatePayload['process']['apps'][number]>
      return {
        name: typeof value.name === 'string' ? value.name : '',
        instance_count:
          typeof value.instance_count === 'number' && Number.isFinite(value.instance_count)
            ? Math.max(0, Math.floor(value.instance_count))
            : 0,
      }
    })
    .filter((app) => app.name.length > 0)
}

function normalizeFocusTarget(
  target: unknown,
): SystemStatePayload['focus']['current'] {
  if (!target || typeof target !== 'object') {
    return undefined
  }

  const value = target as Partial<NonNullable<SystemStatePayload['focus']['current']>>
  const app_name = typeof value.app_name === 'string' ? value.app_name : undefined
  const window_title =
    typeof value.window_title === 'string' ? value.window_title : undefined

  if (!app_name && !window_title) {
    return undefined
  }

  return {
    app_name,
    window_title,
  }
}

function normalizeSystemState(
  systemState?: Partial<SystemStatePayload>,
): SystemStatePayload {
  return {
    process: {
      supported: systemState?.process?.supported === true,
      apps: normalizeProcessApps(systemState?.process?.apps),
    },
    focus: {
      supported: systemState?.focus?.supported === true,
      current: normalizeFocusTarget(systemState?.focus?.current),
    },
  }
}

function normalizeSchedulerState(
  schedulerState?: Partial<SchedulerStatePayload>,
): SchedulerStatePayload {
  return {
    enabled: schedulerState?.enabled !== false,
    matchedRuleIds: Array.isArray(schedulerState?.matchedRuleIds)
      ? schedulerState.matchedRuleIds.filter((value): value is string => typeof value === 'string')
      : [],
    activeRuleId:
      typeof schedulerState?.activeRuleId === 'string'
        ? schedulerState.activeRuleId
        : undefined,
    activeSource:
      schedulerState?.activeSource === 'rule' || schedulerState?.activeSource === 'baseline'
        ? schedulerState.activeSource
        : 'none',
    activeName:
      typeof schedulerState?.activeName === 'string'
        ? schedulerState.activeName
        : undefined,
    activeActions: normalizeActions(schedulerState?.activeActions),
    rules: Array.isArray(schedulerState?.rules)
      ? schedulerState.rules
          .filter((rule) => rule && typeof rule === 'object')
          .map((rule, index) => ({
            id: typeof rule.id === 'string' ? rule.id : `scheduler-rule-${index}`,
            name: typeof rule.name === 'string' ? rule.name : '',
            enabled: rule.enabled !== false,
            matched: rule.matched === true,
            active: rule.active === true,
          }))
      : [],
    lastRecomputeAt:
      typeof schedulerState?.lastRecomputeAt === 'string'
        ? schedulerState.lastRecomputeAt
        : undefined,
    lastAppliedAt:
      typeof schedulerState?.lastAppliedAt === 'string'
        ? schedulerState.lastAppliedAt
        : undefined,
    lastErrors: Array.isArray(schedulerState?.lastErrors)
      ? schedulerState.lastErrors
          .filter((error) => error && typeof error === 'object')
          .map((error) => ({
            message: typeof error.message === 'string' ? error.message : 'unknown error',
            scope: error.scope,
          }))
      : [],
    lastSkipped: normalizeSkippedActions(schedulerState?.lastSkipped),
  }
}

function normalizeActivity(entries: unknown): ActivityEntry[] {
  if (!Array.isArray(entries)) {
    return []
  }

  return entries
    .filter((entry) => entry && typeof entry === 'object')
    .map((entry, index) => {
      const value = entry as Partial<ActivityEntry>
      return {
        id:
          typeof value.id === 'string' && value.id.length > 0
            ? value.id
            : `activity-${index}`,
        timestamp: typeof value.timestamp === 'string' ? value.timestamp : '',
        kind: typeof value.kind === 'string' ? value.kind : 'info',
        title: typeof value.title === 'string' ? value.title : 'Event',
        detail: typeof value.detail === 'string' ? value.detail : undefined,
        context: value.context && typeof value.context === 'object' ? value.context : undefined,
      }
    })
}

function statusText(status: BridgeStatus) {
  if (status === 'connected') {
    return t('statusConnected')
  }
  if (status === 'connecting') {
    return t('statusConnecting')
  }
  return t('statusDisconnected')
}

function activeSourceText(source: string) {
  if (source === 'rule') {
    return t('selectedRule')
  }
  if (source === 'baseline') {
    return t('selectedBaseline')
  }
  return t('idle')
}

function statusPalette(status: BridgeStatus) {
  if (status === 'connected') {
    return 'green'
  }
  if (status === 'connecting') {
    return 'orange'
  }
  return 'red'
}

function StatCard({ title, value, desc }: { title: string; value: string; desc: string }) {
  return (
    <Card.Root variant="outline" bg="bg.panel" size="sm">
      <Card.Body>
        <Text color="fg.muted" fontSize="sm" fontWeight="medium" mb={2}>
          {title}
        </Text>
        <Heading size="xl" letterSpacing="tight" mb={1}>
          {value}
        </Heading>
        <Text color="fg.subtle" fontSize="sm" lineClamp="1">
          {desc}
        </Text>
      </Card.Body>
    </Card.Root>
  )
}

const requestAudioDevices = () => bridge.send('audio_devices')

function App() {
  useLocale()
  const [snapshot, setSnapshot] = useState(EMPTY_SNAPSHOT)
  const [systemState, setSystemState] = useState(EMPTY_SYSTEM_STATE)
  const [schedulerState, setSchedulerState] = useState(EMPTY_SCHEDULER_STATE)
  const [activity, setActivity] = useState<ActivityEntry[]>([])
  const [status, setStatus] = useState<BridgeStatus>('disconnected')
  const [editor, setEditor] = useState<EditorState | null>(null)
  const [audioDevices, setAudioDevices] = useState<AudioSource[]>([])
  const [ruleToDelete, setRuleToDelete] = useState<RuleConfig | null>(null)
  const [flash, setFlash] = useState<{ kind: 'error' | 'success'; text: string } | null>(null)
  const [snapshotReady, setSnapshotReady] = useState(false)
  const [pendingAction, setPendingAction] = useState<string | null>(null)
  const [needsReconnect, setNeedsReconnect] = useState(false)
  const pending = useRef<{ action: string; requestId: string; closeEditor: boolean; timer: ReturnType<typeof setTimeout> } | null>(null)
  const [requestPrefix] = useState(() => Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join(''))
  const nextRequest = useRef(0)

  function clearPending() {
    if (pending.current) clearTimeout(pending.current.timer)
    pending.current = null
    setPendingAction(null)
    setNeedsReconnect(false)
  }

  const handleEvent = useEffectEvent((event: BridgeEvent) => {
    startTransition(() => {
      if (event.type === 'audio_devices') {
        setAudioDevices(event.data)
        return
      }
      if (event.type === 'snapshot') {
        if (!isConfigSnapshot(event.data.config)) {
          setSnapshotReady(false)
          setFlash({ kind: 'error', text: t('operationFailed') })
          return
        }
        setSnapshot(normalizeSnapshot(event.data))
        setSnapshotReady(true)
        return
      }
      if (event.type === 'system_state') {
        setSystemState(normalizeSystemState(event.data))
        return
      }
      if (event.type === 'scheduler_state') {
        setSchedulerState(normalizeSchedulerState(event.data))
        return
      }
      if (event.type === 'activity') {
        setActivity(normalizeActivity(event.data))
        return
      }
      if (event.type === 'save_result') {
        if (!matchingMutation(pending.current, event.data)) return
        const closeEditor = pending.current?.closeEditor
        clearPending()
        if (event.data.ok !== true || !isConfigSnapshot(event.data.config)) {
          setFlash({ kind: 'error', text: t('saveFailed') })
          return
        }
        setFlash({ kind: 'success', text: t('saveOk') })
        setSnapshot((previous) => ({ ...previous, config: normalizeConfig(event.data.config) }))
        if (closeEditor) setEditor(null)
        return
      }
      if (event.type === 'error') {
        if (matchingMutation(pending.current, event.data)) {
          if (event.data.outcomeUnknown) {
            setNeedsReconnect(true)
            setFlash({ kind: 'error', text: t('saveOutcomeUnknown') })
            return
          }
          clearPending()
          setFlash({ kind: 'error', text: t('saveFailed') })
        } else if (event.data.requestId === undefined) {
          // Do not reflect arbitrary plugin/transport errors (paths or tokens).
          setFlash({ kind: 'error', text: t('operationFailed') })
        }
      }
    })
  })

  const handleStatus = useEffectEvent((nextStatus: BridgeStatus) => {
    setStatus(nextStatus)
    if (nextStatus !== 'connected') {
      setSnapshotReady(false)
      if (pending.current) {
        clearPending()
        setFlash({ kind: 'error', text: t('saveOutcomeUnknown') })
      }
    }
  })

  useEffect(() => {
    const unsubscribe = bridge.subscribe(handleEvent)
    const unsubscribeStatus = bridge.subscribeStatus(handleStatus)
    bridge.connect()

    return () => {
      unsubscribe()
      unsubscribeStatus()
      if (pending.current) clearTimeout(pending.current.timer)
      pending.current = null
      bridge.disconnect()
    }
  }, [])

  useEffect(() => {
    if (!flash || flash.kind !== 'success') {
      return
    }
    const timer = window.setTimeout(() => setFlash(null), 3200)
    return () => window.clearTimeout(timer)
  }, [flash])

  const scopeOptions = flattenScopeOptions(snapshot.devices)
  const runningApps = systemState.process.apps.map((app) => app.name)
  const currentFocus = systemState.focus.current
  const mutationDisabled = pendingAction !== null || status !== 'connected' || !snapshotReady
  function sendMutation(action: string, payload: Record<string, unknown>, closeEditor = false) {
    if (pending.current || status !== 'connected' || !snapshotReady) return
    const requestId = `${requestPrefix}:${++nextRequest.current}`
    const timer = setTimeout(() => {
      if (pending.current?.requestId !== requestId) return
      setNeedsReconnect(true)
      setFlash({ kind: 'error', text: t('saveOutcomeUnknown') })
    }, 30000)
    pending.current = { action, requestId, closeEditor, timer }
    setPendingAction(action)
    setFlash(null)
    try {
      if (!bridge.send(action, { ...payload, requestId })) throw new Error('not connected')
    } catch {
      clearPending()
      setFlash({ kind: 'error', text: t('saveFailed') })
    }
  }

  function updateConfig(nextConfig: typeof snapshot.config) {
    sendMutation('save_config', { config: nextConfig }, editor !== null)
  }

  function saveRule(rule: RuleConfig) {
    const nextConfig = cloneData(snapshot.config)
    const index = nextConfig.rules.findIndex((entry) => entry.id === rule.id)
    if (index >= 0) {
      nextConfig.rules[index] = rule
    } else {
      nextConfig.rules.push(rule)
    }
    updateConfig(nextConfig)
  }

  function saveBaseline(actions: ScopeAction[]) {
    const nextConfig = cloneData(snapshot.config)
    nextConfig.baseline.actions = actions
    updateConfig(nextConfig)
  }

  function toggleRule(ruleId: string, enabled: boolean) {
    const nextConfig = cloneData(snapshot.config)
    nextConfig.rules = nextConfig.rules.map((rule) =>
      rule.id === ruleId ? { ...rule, enabled } : rule,
    )
    updateConfig(nextConfig)
  }

  function moveRule(ruleId: string, delta: number) {
    const ids = snapshot.config.rules.map((rule) => rule.id)
    const index = ids.indexOf(ruleId)
    const target = index + delta
    if (index < 0 || target < 0 || target >= ids.length) {
      return
    }
    const nextIds = [...ids]
    const [moved] = nextIds.splice(index, 1)
    nextIds.splice(target, 0, moved)
    sendMutation('reorder_rules', { ruleIds: nextIds })
  }

  function deleteRule() {
    if (!ruleToDelete || pending.current || mutationDisabled) return
    sendMutation('delete_rule', { ruleId: ruleToDelete.id })
    setRuleToDelete(null)
  }

  return (
    <Box minH="100vh" bg="bg.muted" px={{ base: 4, md: 8 }} py={{ base: 6, md: 8 }}>
      <datalist id="automatic-running-apps">
        {runningApps.map((appName) => (
          <option key={appName} value={appName} />
        ))}
      </datalist>

      <Stack gap={8} maxW="7xl" mx="auto">
        {/* Header */}
        <Flex justify="space-between" align="flex-start" wrap="wrap" gap={4}>
          <VStack align="start" gap={1}>
            <Heading size="2xl" fontWeight="bold" letterSpacing="tight">
              {t('title')}
            </Heading>
            <Text color="fg.muted" fontSize="lg">
              {t('subtitle')}
            </Text>
          </VStack>
          <HStack gap={4}>
            <Badge colorPalette={statusPalette(status)} variant="subtle" size="lg" px={3} py={1} rounded="full">
              {statusText(status)}
            </Badge>
            <Box bg="bg.panel" px={4} py={2} rounded="full" borderWidth={1} borderColor="border.subtle">
              <Checkbox.Root
                checked={snapshot.config.enabled}
                disabled={mutationDisabled}
                onCheckedChange={(e) => sendMutation('set_enabled', { enabled: !!e.checked })}
                colorPalette="blue"
              >
                <Checkbox.HiddenInput />
                <Checkbox.Control />
                <Checkbox.Label fontWeight="medium">
                  {snapshot.config.enabled ? t('automationEnabled') : t('automationDisabled')}
                </Checkbox.Label>
              </Checkbox.Root>
            </Box>
          </HStack>
        </Flex>

        {/* Flash Message */}
        {flash && (
          <Alert.Root status={flash.kind} role={flash.kind === 'error' ? 'alert' : 'status'}
            bg="bg.panel" color="fg" borderWidth="1px" borderColor="border.subtle">
            <Alert.Indicator />
            <Alert.Content><Alert.Title>{flash.text}</Alert.Title></Alert.Content>
            {needsReconnect ? <Button size="sm" onClick={() => { bridge.disconnect(); bridge.connect() }}>{t('reloadState')}</Button> : null}
          </Alert.Root>
        )}
        {pendingAction && !needsReconnect ? <Text role="status">{t('saving')}</Text> : null}
        <SchedulerFeedback state={schedulerState} />

        {/* Stats Row */}
        <SimpleGrid columns={{ base: 1, md: 3 }} gap={6}>
          <StatCard
            title={t('selectedSource')}
            value={activeSourceText(schedulerState.activeSource)}
            desc={schedulerState.activeName ?? t('idle')}
          />
          <StatCard
            title={t('selectedActions')}
            value={schedulerState.activeActions.length.toString()}
            desc={t('scopeCount')}
          />
          <StatCard
            title={t('scheduler')}
            value={schedulerState.matchedRuleIds.length.toString()}
            desc={formatTimestamp(schedulerState.lastRecomputeAt)}
          />
        </SimpleGrid>

        {/* Main Content Grid */}
        <Grid templateColumns={{ base: '1fr', lg: '2fr 1fr' }} gap={8} alignItems="start">
          {/* Left Column: Rules */}
          <GridItem>
            <Stack gap={6}>
              <Flex justify="space-between" align="center">
                <Heading size="lg">{t('rulesTab')}</Heading>
                <HStack gap={3}>
                  <Button size="sm" variant="outline" disabled={mutationDisabled} onClick={() => bridge.send('recompute')}>
                    {t('recompute')}
                  </Button>
                  <Button
                    size="sm"
                    colorPalette="blue"
                    disabled={mutationDisabled}
                    onClick={() => setEditor({ kind: 'rule', rule: createEmptyRule(), isNew: true })}
                  >
                    {t('addRule')}
                  </Button>
                </HStack>
              </Flex>

              {/* Rules List */}
              <Stack gap={4}>
                {snapshot.config.rules.length === 0 ? (
                  <Box p={8} textAlign="center" borderWidth={1} rounded="xl" borderStyle="dashed" borderColor="border.subtle">
                    <Text color="fg.muted">{t('noRules')}</Text>
                  </Box>
                ) : (
                  snapshot.config.rules.map((rule, index) => {
                    const runtimeRule = schedulerState.rules.find((r) => r.id === rule.id)
                    return (
                      <Card.Root key={rule.id} variant="outline" bg="bg.panel" opacity={rule.enabled ? 1 : 0.6}>
                        <Card.Body>
                          <Flex justify="space-between" align="flex-start" gap={4}>
                            <VStack align="start" gap={2} flex={1}>
                              <HStack gap={3} wrap="wrap">
                                <Heading size="md">{rule.name || `Rule ${index + 1}`}</Heading>
                                {runtimeRule?.matched && (
                                  <Badge colorPalette="green" variant="subtle">
                                    {t('matched')}
                                  </Badge>
                                )}
                                {runtimeRule?.active && (
                                  <Badge colorPalette="blue" variant="solid">
                                    {t('selectedPlan')}
                                  </Badge>
                                )}
                                {!rule.enabled && (
                                  <Badge colorPalette="gray" variant="subtle">
                                    {t('disabled')}
                                  </Badge>
                                )}
                              </HStack>
                            </VStack>
                            <Checkbox.Root
                              checked={rule.enabled}
                              disabled={mutationDisabled}
                              aria-label={`${t('enabled')}: ${rule.name || rule.id}`}
                              onCheckedChange={(e) => toggleRule(rule.id, !!e.checked)}
                              colorPalette="blue"
                            >
                              <Checkbox.HiddenInput />
                              <Checkbox.Control />
                            </Checkbox.Root>
                          </Flex>
                        </Card.Body>
                        <Separator />
                        <Card.Footer py={2} px={4}>
                          <HStack gap={2} ml="auto">
                            <Button size="xs" variant="ghost" disabled={mutationDisabled} onClick={() => setEditor({ kind: 'rule', rule, isNew: false })}>
                              {t('edit')}
                            </Button>
                            <Button size="xs" variant="ghost" onClick={() => moveRule(rule.id, -1)} disabled={mutationDisabled || index === 0}>
                              {t('moveUp')}
                            </Button>
                            <Button
                              size="xs"
                              variant="ghost"
                              onClick={() => moveRule(rule.id, 1)}
                              disabled={mutationDisabled || index === snapshot.config.rules.length - 1}
                            >
                              {t('moveDown')}
                            </Button>
                            <Button size="xs" variant="ghost" colorPalette="red" disabled={mutationDisabled} onClick={() => setRuleToDelete(rule)}>
                              {t('delete')}
                            </Button>
                          </HStack>
                        </Card.Footer>
                      </Card.Root>
                    )
                  })
                )}
              </Stack>

              {/* Baseline */}
              <Card.Root variant="outline" bg="bg.panel">
                <Card.Body>
                  <Flex justify="space-between" align="center">
                    <VStack align="start" gap={1}>
                      <HStack gap={3}>
                        <Heading size="md">{t('baseline')}</Heading>
                        {schedulerState.activeSource === 'baseline' && (
                          <Badge colorPalette="blue" variant="solid">
                            {t('selectedPlan')}
                          </Badge>
                        )}
                      </HStack>
                      <Text color="fg.muted" fontSize="sm">
                        {snapshot.config.baseline.actions.length} {t('actions')}
                      </Text>
                    </VStack>
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={mutationDisabled}
                      onClick={() => setEditor({ kind: 'baseline', actions: snapshot.config.baseline.actions })}
                    >
                      {t('edit')}
                    </Button>
                  </Flex>
                </Card.Body>
              </Card.Root>
            </Stack>
          </GridItem>

          {/* Right Column: Live State */}
          <GridItem>
            <Stack gap={6} position="sticky" top={8}>
              <Heading size="lg">{t('liveStateTab')}</Heading>

              {/* Current Focus */}
              <Card.Root variant="outline" bg="bg.panel">
                <Card.Header pb={2}>
                  <Heading size="xs" color="fg.muted" textTransform="uppercase" letterSpacing="wider">
                    {t('currentFocus')}
                  </Heading>
                </Card.Header>
                <Card.Body pt={0}>
                  <Heading size="md" mb={1}>
                    {currentFocus?.app_name ?? t('noForeground')}
                  </Heading>
                  <Text color="fg.muted" fontSize="sm" lineClamp="2">
                    {currentFocus?.window_title ?? t('windowTitle')}
                  </Text>
                </Card.Body>
              </Card.Root>

              {/* Activity */}
              <Card.Root variant="outline" bg="bg.panel">
                <Card.Header pb={2}>
                  <Heading size="xs" color="fg.muted" textTransform="uppercase" letterSpacing="wider">
                    {t('activity')}
                  </Heading>
                </Card.Header>
                <Card.Body pt={0}>
                  {activity.length === 0 ? (
                    <Text color="fg.muted" fontSize="sm">
                      {t('noActivity')}
                    </Text>
                  ) : (
                    <Stack gap={4}>
                      {activity.slice(0, 8).map((entry) => {
                        const { title, detail } = activityCopy(entry)
                        return (
                        <Box
                          key={entry.id}
                          position="relative"
                          pl={4}
                          _before={{
                            content: '""',
                            position: 'absolute',
                            left: 0,
                            top: 2,
                            bottom: -6,
                            width: '2px',
                            bg: 'border.subtle',
                            borderRadius: 'full',
                          }}
                          _last={{ _before: { display: 'none' } }}
                        >
                          <Box
                            position="absolute"
                            left="-3px"
                            top="2"
                            boxSize="8px"
                            rounded="full"
                            bg={entry.kind === 'error' ? 'red.500' : 'blue.500'}
                            ring="4px"
                            ringColor="bg.panel"
                          />
                          <VStack align="start" gap={0.5}>
                            <HStack justify="space-between" w="full">
                              <Text fontSize="sm" fontWeight="medium">
                                {title}
                              </Text>
                              <Text fontSize="xs" color="fg.muted">
                                {formatTimestamp(entry.timestamp, true)}
                              </Text>
                            </HStack>
                            {detail && (
                              <Text fontSize="xs" color="fg.muted" lineClamp="2">
                                {detail}
                              </Text>
                            )}
                          </VStack>
                        </Box>
                        )
                      })}
                    </Stack>
                  )}
                </Card.Body>
              </Card.Root>

              {/* Running Apps */}
              <Card.Root variant="outline" bg="bg.panel">
                <Card.Header pb={2}>
                  <Heading size="xs" color="fg.muted" textTransform="uppercase" letterSpacing="wider">
                    {t('runningApps')} ({runningApps.length})
                  </Heading>
                </Card.Header>
                <Card.Body pt={0}>
                  {runningApps.length === 0 ? (
                    <Text color="fg.muted" fontSize="sm">
                      {t('noRunningApps')}
                    </Text>
                  ) : (
                    <Box
                      maxH="240px"
                      overflowY="auto"
                      pr={2}
                      css={{
                        '&::-webkit-scrollbar': { width: '4px' },
                        '&::-webkit-scrollbar-thumb': {
                          background: 'var(--chakra-colors-border-muted)',
                          borderRadius: '4px',
                        },
                      }}
                    >
                      <Stack gap={1}>
                        {runningApps.map((appName) => (
                          <Text
                            key={appName}
                            fontSize="sm"
                            py={1}
                            borderBottomWidth={1}
                            borderColor="border.subtle"
                            _last={{ borderBottomWidth: 0 }}
                          >
                            {appName}
                          </Text>
                        ))}
                      </Stack>
                    </Box>
                  )}
                </Card.Body>
              </Card.Root>
            </Stack>
          </GridItem>
        </Grid>
      </Stack>

      <Dialog.Root
        role="alertdialog"
        placement="center"
        size="sm"
        closeOnInteractOutside={false}
        open={ruleToDelete !== null}
        onOpenChange={({ open }) => { if (!open) setRuleToDelete(null) }}
      >
        <Portal>
          <Dialog.Backdrop />
          <Dialog.Positioner px="4">
            <Dialog.Content rounded="xl">
              <Dialog.Header><Dialog.Title>{t('deleteRuleTitle')}</Dialog.Title></Dialog.Header>
              <Dialog.Body>
                <Dialog.Description>
                  {ruleToDelete?.name && (
                    <Text as="span" display="block" color="fg" fontWeight="semibold" mb="2" overflowWrap="anywhere">
                      {ruleToDelete.name}
                    </Text>
                  )}
                  {t('deleteRulePrompt')}
                </Dialog.Description>
              </Dialog.Body>
              <Dialog.Footer gap="2">
                <Dialog.CloseTrigger asChild position="static">
                  <Button size="sm" variant="outline" minW="20" data-autofocus>{t('cancel')}</Button>
                </Dialog.CloseTrigger>
                <Button size="sm" colorPalette="red" minW="20" disabled={mutationDisabled} onClick={deleteRule}>
                  {t('confirmDeleteRule')}
                </Button>
              </Dialog.Footer>
            </Dialog.Content>
          </Dialog.Positioner>
        </Portal>
      </Dialog.Root>
      <RuleEditorDrawer
        open={editor !== null}
        busy={pendingAction !== null}
        saveDisabled={mutationDisabled}
        error={flash?.kind === 'error' ? flash.text : undefined}
        onReload={needsReconnect ? () => { bridge.disconnect(); bridge.connect() } : undefined}
        editor={editor}
        effects={snapshot.effects}
        audioDevices={audioDevices}
        requestAudioDevices={status === 'connected' ? requestAudioDevices : undefined}
        scopeOptions={scopeOptions}
        runningApps={runningApps}
        onClose={() => setEditor(null)}
        onSaveRule={saveRule}
        onSaveBaseline={saveBaseline}
      />
    </Box>
  )
}

export default App
