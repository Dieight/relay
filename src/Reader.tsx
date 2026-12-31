import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react'
import {
  ArrowLeft,
  ArrowUp,
  ArrowUpRight,
  BookOpenText,
  Check,
  ChevronDown,
  ChevronRight,
  CircleHelp,
  Link,
  ListChecks,
  Minus,
  Plus,
  Search,
} from 'lucide-react'
import { Fault, taskVisibility, visibilityNames, type Task } from '../shared/model'
import { workStatus, workStatusLabels } from '../shared/work-status'
import { wakeActor, wakeTask } from '../shared/wake'
import { copyText, describe, readTasks, type TaskResult } from './api'
import { useHub } from './context'
import {
  chapters,
  firstChapter,
  readingHash,
  readingSize,
  sizes,
  type Chapter,
  type ReadingRoute,
} from './reading'
import { ReadContent, readingHeadline, ReadingError } from './ReadContent'
import { WakeGuide } from './WakeGuide'
import { hasTaskActions, TaskActions } from './Drawer'
import { stamp } from './visuals'

function getSize() {
  const compact = window.matchMedia('(max-width: 760px)').matches
  const key = compact ? 'relay.reader.mobileSize' : 'relay.reader.size'
  let saved = null
  try {
    saved = localStorage.getItem(key)
  } catch {
    /* Private browsing can disable storage. */
  }
  return { key, size: readingSize(saved, compact), compact }
}

function useSize() {
  const [prefs, set] = useState(getSize)
  useEffect(() => {
    const mq = window.matchMedia('(max-width: 760px)')
    const update = () => set(getSize())
    mq.addEventListener('change', update)
    return () => mq.removeEventListener('change', update)
  }, [])
  function resize(size: number) {
    if (!sizes.includes(size)) return
    set({ ...prefs, size })
    try {
      localStorage.setItem(prefs.key, String(size))
    } catch {
      /* Use the in-memory value. */
    }
  }
  return { size: prefs.size, resize, reset: () => resize(readingSize(null, prefs.compact)) }
}

function CopyLink({ hash }: { hash: string }) {
  const { notify } = useHub()
  const [copied, set] = useState(false)
  const timer = useRef<number | undefined>(undefined)
  useEffect(() => () => clearTimeout(timer.current), [])
  async function copy() {
    try {
      await copyText(location.origin + '/' + hash)
      set(true)
      clearTimeout(timer.current)
      timer.current = window.setTimeout(() => set(false), 2200)
    } catch (e) {
      notify(describe(e))
    }
  }
  return (
    <button
      className="rd-link"
      onClick={copy}
      title="复制阅读链接"
      aria-label={copied ? '阅读链接已复制' : '复制阅读链接'}
    >
      {copied ? <Check size={20} /> : <Link size={19} />}
      <span>{copied ? '已复制' : '复制链接'}</span>
    </button>
  )
}

function Library() {
  const {
    board: { tasks, revision, me },
    request,
    preview,
  } = useHub()
  const [filter, search] = useState('')
  const [all, expand] = useState(false)
  const [extra, setExtra] = useState<{ rev: number; list: Task[]; error?: string } | null>(null)
  const [attempt, retry] = useState(0)
  const data = extra?.rev === revision ? extra : null
  useEffect(() => {
    let active = true
    if (!all) return
    void Promise.all([readTasks(request, 'scope=done'), readTasks(request, 'archived=true')])
      .then(([done, archive]) => {
        if (active) setExtra({ rev: revision, list: [...done, ...archive] })
      })
      .catch(e => {
        if (active) setExtra({ rev: revision, list: [], error: describe(e) })
      })
    return () => {
      active = false
    }
  }, [all, request, revision, attempt])
  const q = filter
    .trim()
    .toLowerCase()
    .replace(/^#?0*([1-9]\d*)$/, '#$1')
  const visible = [...new Map([...tasks, ...(all && data ? data.list : [])].map(t => [t.id, t])).values()]
    .filter(t => (t.title + ' ' + t.project + ' #' + t.id).toLowerCase().includes(q))
    .sort((a, b) => b.updatedAt - a.updatedAt || b.id - a.id)
  return (
    <div className="rd-library">
      <div className="rd-library-head">
        <h1>
          大字阅读
          <span className="rd-period" />
        </h1>
        {wakeActor(me) && !preview && (
          <a className="rd-utility" href={readingHash(false, undefined, 'guide')}>
            <CircleHelp size={22} />
            会话怎么用
            <ArrowUpRight size={19} />
          </a>
        )}
      </div>
      <div className="rd-searchbar">
        <label>
          <Search size={24} />
          <input
            type="search"
            value={filter}
            onChange={e => search(e.target.value)}
            placeholder="搜索工单、项目或编号"
            aria-label="搜索工单、项目或编号"
          />
        </label>
        <label>
          <input type="checkbox" checked={all} onChange={e => expand(e.target.checked)} />
          包含更早与归档工单
        </label>
      </div>
      {all && !data && (
        <p role="status" className="rd-notice">
          正在读取更早的工单…
        </p>
      )}
      {all && data?.error && (
        <ReadingError
          message={data.error}
          retry={() => {
            setExtra(null)
            retry(n => n + 1)
          }}
        />
      )}
      <div className="rd-shelf">
        {visible.map(t => (
          <a key={t.id} href={readingHash(preview, t.id)}>
            <span className="rd-number">#{String(t.id).padStart(3, '0')}</span>
            <span className="rd-shelf-title">
              <span>
                {t.project}　·　{t.archived ? '已归档' : workStatusLabels[workStatus(t)]}　·　
                {stamp(t.updatedAt)}
              </span>
              <strong>{t.title}</strong>
            </span>
            <ArrowUpRight size={34} strokeWidth={2.4} />
          </a>
        ))}
      </div>
      {!visible.length && (!all || data) && !data?.error && (
        <p className="rd-notice">{q ? '没有匹配的工单。' : '这里还没有可以阅读的工单。'}</p>
      )}
    </div>
  )
}

function availableChapters(task: Task, showWakes: boolean): Chapter[] {
  const list: Chapter[] = ['summary', 'plan']
  if (task.review) list.push('report', 'review')
  list.push('history', 'discussion')
  if (showWakes) list.push('wakes', 'guide')
  return list
}
function Cover({ task }: { task?: Task }) {
  return (
    <div className="rd-cover">
      <div>
        <span>{task?.project ?? 'Relay'}</span>
        <i aria-hidden="true" />
      </div>
      <b>{task ? '#' + String(task.id).padStart(3, '0') : '指南'}</b>
      {task && (
        <div className="rd-status">
          {task.archived ? '已归档' : workStatusLabels[workStatus(task)]}　/　
          {visibilityNames[taskVisibility(task)]}
        </div>
      )}
    </div>
  )
}

type ReaderProps = {
  route: ReadingRoute
  covered?: boolean
  leave: (id: number | null) => void
  select: (chapter: Chapter) => void
}

export function Reader({ route, leave, select, covered = false }: ReaderProps) {
  const {
    request,
    preview,
    board: { revision, me },
  } = useHub()
  const { size, resize, reset } = useSize()
  const [record, setRecord] = useState<{ rev: number; detail?: TaskResult; error?: string } | null>(null)
  const [retry, reload] = useState(0)
  const [depth, setDepth] = useState(1)
  const scroller = useRef<HTMLDivElement>(null)
  const progress = useRef<HTMLDivElement>(null)
  const { id, chapter } = route
  const current = record?.rev === revision ? record : null
  const task = current?.detail?.task
  const canOperate = !!task && hasTaskActions(task, me)
  const library = !id && !chapter
  const guideAllowed = !preview && wakeActor(me)
  const options: Chapter[] = task
    ? availableChapters(task, guideAllowed && wakeTask(task))
    : !id && guideAllowed
      ? ['guide']
      : []
  const active = chapter ?? (task ? firstChapter(task) : 'plan')
  const chapterIndex = options.indexOf(active)
  const next = options[chapterIndex + 1]
  const position = sizes.indexOf(size)
  // Pin the initially inferred chapter before any task mutation can change its status.
  useEffect(() => {
    if (task && !chapter) select(firstChapter(task))
  }, [task, chapter, select])

  useEffect(() => {
    if (!id) return
    let live = true
    request<TaskResult>('/tasks/' + id)
      .then(detail => {
        if (live) setRecord({ rev: revision, detail })
      })
      .catch(e => {
        if (live)
          setRecord({
            rev: revision,
            error:
              e instanceof Fault && [403, 404].includes(e.status)
                ? '找不到这张工单，或你已没有查看权限。'
                : describe(e),
          })
      })
    return () => {
      live = false
    }
  }, [request, revision, id, retry])

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (
        covered ||
        event.defaultPrevented ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        (event.target instanceof HTMLElement && event.target.closest('dialog[open]'))
      )
        return
      if (event.target instanceof HTMLElement && event.target.matches('input,select,textarea')) return
      if (event.key === 'Escape') {
        event.preventDefault()
        backAction()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })
  useLayoutEffect(() => {
    setDepth(1)
    scroller.current?.style.removeProperty('--rd-height')
    scroller.current?.scrollTo(0, 0)
    scroller.current?.focus({ preventScroll: true })
  }, [id, chapter])
  useEffect(() => {
    const old = document.title
    document.title = (id ? '#' + id + ' · ' : '') + (library ? '大字阅读' : chapters[active]) + ' · Relay'
    return () => {
      document.title = old
    }
  }, [library, id, active])
  useEffect(() => {
    const node = scroller.current!
    function update() {
      const scrollable = node.scrollHeight - node.clientHeight
      if (progress.current)
        progress.current.style.transform =
          'scaleX(' + (scrollable > 0 ? Math.min(1, Math.max(0, node.scrollTop / scrollable)) : 0) + ')'
    }
    // Reserve only the height, never the text, while a new board revision
    // revalidates this view and loads the pages the reader already opened.
    const observer = new ResizeObserver(() => {
      if (node.querySelector('.rd-layout') && !node.querySelector('.rd-loading'))
        node.style.setProperty('--rd-height', node.firstElementChild!.clientHeight + 'px')
      update()
    })
    observer.observe(node)
    observer.observe(node.firstElementChild!)
    node.addEventListener('scroll', update, { passive: true })
    return () => {
      observer.disconnect()
      node.removeEventListener('scroll', update)
    }
  }, [library, active, current])
  function jumpActions() {
    const el = document.getElementById('reader-task-actions')
    el?.scrollIntoView({ block: 'start' })
    el?.focus({ preventScroll: true })
  }
  const back = current?.error ? '返回看板' : id ? '返回任务' : chapter ? '阅读目录' : '返回看板'
  function backAction() {
    if (!id && chapter) {
      location.hash = readingHash(preview)
      return
    }
    leave(id && !current?.error ? id : null)
  }

  return (
    <main className="reader" style={{ '--rd-font': size + 'px' } as CSSProperties}>
      <header className="rd-toolbar">
        <button className="rd-back" onClick={backAction} title={back + ' (Esc)'} aria-label={back}>
          <ArrowLeft size={25} strokeWidth={2.7} />
          <span>{back}</span>
        </button>
        <a className="rd-brand" href={readingHash(preview)} aria-label="大字阅读目录">
          <img src="/relay.svg" width="30" height="30" alt="" />
          <b>Relay</b>
          <span>大字报</span>
        </a>
        <div className="rd-tools">
          <div className="rd-font" role="group" aria-label="正文字号">
            <button
              onClick={() => resize(sizes[position - 1])}
              disabled={position === 0}
              title="缩小字号"
              aria-label="缩小字号"
            >
              <Minus size={21} />
            </button>
            <button
              onClick={reset}
              title="恢复默认字号"
              aria-label={'当前字号 ' + size + ' 像素，恢复默认字号'}
            >
              <span aria-live="polite">{size}</span>
              <small>px</small>
            </button>
            <button
              onClick={() => resize(sizes[position + 1])}
              disabled={position === sizes.length - 1}
              title="放大字号"
              aria-label="放大字号"
            >
              <Plus size={21} />
            </button>
          </div>
          {!preview && (
            <CopyLink
              key={active}
              hash={readingHash(false, id, library ? undefined : (chapter ?? (task ? active : undefined)))}
            />
          )}
        </div>
        <div className="rd-progress" ref={progress} aria-hidden="true" />
      </header>
      {task && (
        <div className="rd-picker">
          <span>#{String(task.id).padStart(3, '0')}</span>
          <label>
            <select aria-label="阅读章节" value={active} onChange={e => select(e.target.value as Chapter)}>
              {chapterIndex < 0 && <option value={active}>选择章节</option>}
              {options.map(c => (
                <option key={c} value={c}>
                  {chapters[c]}
                </option>
              ))}
            </select>
            <ChevronDown size={19} />
          </label>
          {canOperate && (
            <button className="rd-action-jump" aria-label="前往工单操作" onClick={jumpActions}>
              <ListChecks size={20} />
              <span>操作</span>
            </button>
          )}
        </div>
      )}
      <div className="rd-scroll" ref={scroller} tabIndex={-1}>
        {library ? (
          <Library />
        ) : current?.error ? (
          <ReadingError
            message={current.error}
            retry={() => {
              setRecord(null)
              reload(n => n + 1)
            }}
          />
        ) : id && !task ? (
          <div className="rd-loading">
            <p role="status" className="rd-notice">
              正在读取工单…
            </p>
          </div>
        ) : (
          <div className="rd-layout">
            <nav className="rd-toc" aria-label="本页目录">
              <Cover task={task} />
              {task &&
                options.map((c, index) => (
                  <a
                    href={readingHash(preview, id, c)}
                    key={c}
                    aria-current={active === c ? 'page' : undefined}
                    onClick={e => {
                      if (e.ctrlKey || e.shiftKey || e.metaKey || e.altKey || e.button !== 0) return
                      e.preventDefault()
                      if (c === chapter) scroller.current?.scrollTo(0, 0)
                      else select(c)
                    }}
                  >
                    <span>{String(index + 1).padStart(2, '0')}</span>
                    {chapters[c]}
                    {active === c && <ChevronRight size={20} strokeWidth={3} />}
                  </a>
                ))}
              {canOperate && (
                <button className="rd-action-jump" aria-label="前往工单操作" onClick={jumpActions}>
                  <ListChecks size={20} />
                  <span>工单操作</span>
                </button>
              )}
              <a className="rd-index-link" href={readingHash(preview)}>
                <BookOpenText size={19} />
                全部工单
              </a>
            </nav>
            <article className="rd-article" aria-label={chapters[active]}>
              {task && <div className="rd-task-title">{task.title}</div>}
              {chapterIndex < 0 ? (
                <div className="rd-notice">
                  <p>当前没有可查看的这一章节。</p>
                  {task && (
                    <button className="rd-utility" onClick={() => select('plan')}>
                      阅读任务方案
                    </button>
                  )}
                  {task && <TaskActions task={task} origin="reader" />}
                </div>
              ) : (
                <>
                  <h1 className="rd-headline">
                    {readingHeadline(active, task)}
                    <span className="rd-period" />
                  </h1>
                  {active === 'guide' ? (
                    <WakeGuide task={task} />
                  ) : (
                    current?.detail && (
                      <ReadContent
                        key={active + '/' + revision}
                        detail={current.detail}
                        chapter={active}
                        depth={depth}
                        more={() => setDepth(d => d + 1)}
                      />
                    )
                  )}
                  {task && <TaskActions task={task} origin="reader" />}
                  <footer className="rd-bottom">
                    <button
                      onClick={() => {
                        scroller.current?.scrollTo(0, 0)
                        scroller.current?.focus({ preventScroll: true })
                      }}
                    >
                      <ArrowUp size={21} />
                      回到顶部
                    </button>
                    {next && (
                      <button className="rd-next" onClick={() => select(next)}>
                        {chapters[next]}
                        <ChevronRight size={24} />
                      </button>
                    )}
                  </footer>
                </>
              )}
            </article>
          </div>
        )}
      </div>
    </main>
  )
}
