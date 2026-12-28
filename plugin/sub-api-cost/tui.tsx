import { Plugin } from "@opencode/plugin/tui"
import { createEffect, createMemo, createSignal, For, on, onCleanup, Show } from "solid-js"
import { buildCatalog, formatUSD, isVisible, summarize, type Catalog, type Step } from "./pricing"

const PRICES_URL = "https://models.dev/api.json"
const DAY = 24 * 60 * 60 * 1000
const PAGE = 100

function CostPanel(props: { context: any; sessionID: string; catalog: () => Catalog }) {
  const context = props.context
  const [steps, setSteps] = createSignal<Step[]>([])
  const [failed, setFailed] = createSignal(false)
  const known = new Map<string, Step>()
  const loaded = new Set<string>()
  let generation = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let running = false
  let again = false

  // Reads newest first, and stops at steps it already has once a session was read in full.
  async function readSession(session: any, current: () => boolean) {
    const forkedAt = session.fork ? session.time.created : 0
    let cursor: string | undefined
    while (current()) {
      const page: any = await context.client.message.list(
        cursor
          ? { sessionID: session.id, limit: PAGE, type: "assistant", cursor }
          : { sessionID: session.id, limit: PAGE, order: "desc", type: "assistant" },
      )
      if (!current()) return
      let overlap = false
      for (const message of page.data) {
        if (message.type !== "assistant" || !message.tokens) continue
        // A fork's history starts with messages the original session already paid for.
        if (message.time.created < forkedAt) continue
        if (known.has(message.id)) overlap = true
        known.set(message.id, {
          id: message.id,
          sessionID: session.id,
          providerID: message.model.providerID,
          modelID: message.model.id,
          recorded: message.cost ?? 0,
          tokens: message.tokens,
        })
      }
      if (page.data.length < PAGE || !page.cursor.next || (overlap && loaded.has(session.id))) break
      cursor = page.cursor.next
    }
    if (current()) loaded.add(session.id)
  }

  async function children(parentID: string) {
    const result: any[] = []
    let cursor: string | undefined
    do {
      const page: any = await context.client.session.list({ parentID, limit: PAGE, ...(cursor ? { cursor } : {}) })
      result.push(...page.data)
      cursor = page.data.length < PAGE ? undefined : (page.cursor.next ?? undefined)
    } while (cursor)
    return result
  }

  async function refresh() {
    if (running) {
      again = true
      return
    }
    running = true
    const mine = generation
    const current = () => mine === generation
    try {
      const queue: any[] = [await context.client.session.get({ sessionID: props.sessionID })]
      while (queue.length > 0 && current()) {
        const session = queue.shift()
        await readSession(session, current)
        queue.push(...(await children(session.id)))
      }
      if (current()) {
        setSteps([...known.values()])
        setFailed(false)
      }
    } catch {
      if (current()) setFailed(true)
    } finally {
      running = false
      if (again) {
        again = false
        schedule(0)
      }
    }
  }

  function schedule(delay = 400) {
    clearTimeout(timer)
    timer = setTimeout(() => void refresh(), delay)
  }

  createEffect(
    on(
      () => props.sessionID,
      () => {
        generation++
        known.clear()
        loaded.clear()
        setSteps([])
        schedule(0)
      },
    ),
  )
  const stops = [
    context.data.on("session.step.ended", () => schedule()),
    context.data.on("session.step.failed", () => schedule()),
  ]
  onCleanup(() => {
    generation++
    again = false
    clearTimeout(timer)
    for (const stop of stops) stop()
  })

  const summary = createMemo(() => {
    const location = context.data.session.get(props.sessionID)?.location
    return summarize(steps(), props.sessionID, context.data.location.model.list(location) ?? [], props.catalog())
  })
  const muted = () => context.theme.text.muted

  return (
    <Show when={isVisible(summary()) || failed()}>
      <box>
        <text fg={context.theme.text.base}>
          <b>Covered by plan</b>
        </text>
        <Show when={!failed()} fallback={<text fg={muted()}>could not read usage</text>}>
          <text fg={muted()}>{`≈ ${formatUSD(summary().total)} at API prices`}</text>
          <For each={summary().rows}>
            {(row) => (
              <text fg={muted()}>
                {`  ${row.name}  ${row.state === "priced" ? formatUSD(row.cost) : row.state === "free" ? "free" : "no price"}`}
              </text>
            )}
          </For>
          <Show when={summary().subagents > 0}>
            <text fg={muted()}>{`  incl. ${formatUSD(summary().subagents)} subagents`}</text>
          </Show>
        </Show>
      </box>
    </Show>
  )
}

export default Plugin.define({
  id: "local.sub-api-cost.tui",
  setup(context: any) {
    const [prices, updatePrices] = context.storage.store("prices", {
      initial: { fetched: 0, catalog: {} as Catalog },
    })

    // Plain download of the public price list; the last copy is kept for offline use.
    async function updateCatalog() {
      if (Date.now() - prices.fetched < DAY) return
      try {
        const response = await fetch(PRICES_URL, { signal: AbortSignal.timeout(20_000) })
        if (!response.ok) return
        const catalog = buildCatalog(await response.json())
        if (Object.keys(catalog).length === 0) return
        await updatePrices((draft: any) => {
          draft.fetched = Date.now()
          draft.catalog = catalog
        })
      } catch {
        // Offline: keep the stored prices and try again later.
      }
    }
    void updateCatalog()
    const timer = setInterval(() => void updateCatalog(), 60 * 60 * 1000)

    const remove = context.ui.slot({
      append: "sidebar.content",
      render: (input: { sessionID: string }) => (
        <CostPanel context={context} sessionID={input.sessionID} catalog={() => prices.catalog} />
      ),
    })
    return () => {
      clearInterval(timer)
      remove?.()
    }
  },
})
