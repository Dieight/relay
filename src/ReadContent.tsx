import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Check, Copy, RefreshCw } from 'lucide-react'
import type { DiscussionPage } from '../shared/discussion'
import { displayHandle, actionText, type Activity, type Handoff, type Task } from '../shared/model'
import { sessionLabels, wakeLabels, type WakeList } from '../shared/wake'
import { copyText, describe, type TaskResult } from './api'
import { useHub } from './context'
import { excerpt, planParts, readingHash, type Chapter } from './reading'
import { Bot, nameOf, stamp } from './visuals'
import {
  EvidenceNote,
  ExperienceNote,
  FindingNote,
  ContinuationNote,
  InheritanceNote,
  ObligationsNote,
  ObligationResolutionNote,
} from './ReviewWorkflow'

// Text nodes only. Never turn task text into HTML, external embeds or executable links.
function inline(text: string) {
  return text.split(/(`[^`\n]+`|\*\*[^*\n]+\*\*)/g).map((part, index) => {
    if (!(index % 2)) return part
    return part.startsWith('`') ? (
      <code key={index}>{part.slice(1, -1)}</code>
    ) : (
      <strong key={index}>{part.slice(2, -2)}</strong>
    )
  })
}

function Prose({ text }: { text: string }) {
  const lines = text.split(/\r?\n/)
  const blocks: ReactNode[] = []
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (!line.trim()) continue
    if (/^```[\w-]*\s*$/.test(line)) {
      const end = lines.indexOf('```', i + 1)
      if (end > i) {
        blocks.push(<pre key={i}>{lines.slice(i + 1, end).join('\n')}</pre>)
        i = end
        continue
      }
    }
    const heading = /^#{1,5}\s+(.+)/.exec(line)
    if (heading) blocks.push(<h3 key={i}>{inline(heading[1])}</h3>)
    else blocks.push(<p key={i}>{inline(line)}</p>)
  }
  return <div className="rd-prose">{blocks}</div>
}

export function ReadingError({ message, retry }: { message: string; retry: () => void }) {
  return (
    <div className="rd-notice" role="alert">
      <p>{message}</p>
      <button className="rd-utility" onClick={retry}>
        <RefreshCw size={18} />
        重新加载
      </button>
    </div>
  )
}

function CopySource({ text }: { text: string }) {
  const { notify } = useHub()
  const [copied, setCopied] = useState(false)
  const timer = useRef<number | undefined>(undefined)
  useEffect(() => () => clearTimeout(timer.current), [])
  async function copy() {
    try {
      await copyText(text)
      setCopied(true)
      clearTimeout(timer.current)
      timer.current = window.setTimeout(() => setCopied(false), 2000)
    } catch (e) {
      notify(describe(e))
    }
  }
  return (
    <button type="button" className="rd-copy" onClick={copy}>
      {copied ? <Check size={18} /> : <Copy size={18} />}
      <span aria-live="polite">{copied ? '已复制' : '复制原文'}</span>
    </button>
  )
}

function Byline({ by, at, label, text }: { by: string; at: number; label?: string; text?: string }) {
  const {
    board: { actors },
  } = useHub()
  return (
    <div className="rd-byline">
      <span className="rd-author">
        <Bot id={by} size={30} />
        {nameOf(actors, by)}
      </span>
      {label && <span>{label}</span>}
      <time dateTime={new Date(at).toISOString()}>{stamp(at)}</time>
      {text && <CopySource text={text} />}
    </div>
  )
}
function Section({ title, text, raw }: { title: string; text: string; raw?: boolean }) {
  return (
    <section className="rd-part">
      <header>
        <h3>{title}</h3>
        <CopySource text={text} />
      </header>
      {raw ? (
        <div className="rd-prose">
          <p>{text}</p>
        </div>
      ) : (
        <Prose text={text} />
      )}
    </section>
  )
}
function HandoffText({ handoff }: { handoff: Handoff }) {
  return (
    <>
      <Section title="已完成" text={handoff.done} />
      <Section title="下一步" text={handoff.next} />
      {handoff.context && <Section title="阻碍与参考" text={handoff.context} />}
    </>
  )
}

function EventEntry({ event: e }: { event: Activity }) {
  const {
    board: { actors },
  } = useHub()
  return (
    <section className="rd-entry">
      <Byline by={e.by} at={e.at} text={e.message && !e.handoff ? e.message : undefined} />
      <h3>
        {actionText[e.kind]}
        {e.target && ' → ' + nameOf(actors, e.target)}
        {e.reviewRound && ' · 第 ' + e.reviewRound + ' 轮'}
        {e.reviewMode === 'self' && ' · 自审'}
        {e.progress !== null && ' · ' + e.progress + '%'}
      </h3>
      {e.handoff ? <HandoffText handoff={e.handoff} /> : e.message && <Prose text={e.message} />}
      {e.reviewVerification && (
        <details>
          <summary>该轮真实独立核验证据</summary>
          <EvidenceNote
            evidence={e.reviewVerification}
            label={
              e.verificationSourceRound && e.verificationSourceRound !== e.reviewRound
                ? '真实源于第 ' + e.verificationSourceRound + ' 轮的独立核验'
                : '独立核验'
            }
          />
        </details>
      )}
      <InheritanceNote items={e.inheritedChecks ?? []} confirmed />
      <ObligationResolutionNote items={e.obligationResolutions ?? []} />
      <ObligationsNote items={e.reviewObligations ?? []} grants={e.reviewScopeGrants ?? []} />
    </section>
  )
}

type Page = TaskResult | DiscussionPage | WakeList
function entries(page: Page) {
  if ('events' in page) return page.events.map(e => <EventEntry key={e.seq} event={e} />)
  if ('messages' in page)
    return page.messages.map(m => (
      <section className="rd-entry" key={m.id}>
        <Byline
          by={m.author}
          at={m.createdAt}
          label={'留言 #' + m.id + (m.replyTo ? ' · 回复 #' + m.replyTo : '')}
          text={m.text}
        />
        <Prose text={m.text} />
      </section>
    ))
  return page.wakes.map(w => (
    <section className="rd-entry" key={w.id}>
      <Byline by={w.sender} at={w.createdAt} label={'唤醒 #' + w.id + ' → @' + displayHandle(w.target)} />
      <h3>
        {wakeLabels[w.state]} · {sessionLabels[w.sessionMode ?? 'temporary']}
      </h3>
      <Section title={w.continuation ? '回退接续' : w.mode === 'ask' ? '提问' : '执行交接'} text={w.text} />
      {w.result && <Section title={w.state === 'replied' ? '回复' : '处理结果'} text={w.result} />}
    </section>
  ))
}

// Keyed to the authorized task revision. A new account, task or revision
// unmounts these pages before a response for the next view can appear.
type Pagination = { depth: number; more: () => void }
function Stream({
  detail,
  chapter,
  depth,
  more,
}: Pagination & { detail: TaskResult; chapter: 'history' | 'discussion' | 'wakes' }) {
  const { request } = useHub()
  const history = chapter === 'history'
  const path = '/tasks/' + detail.task.id + (history ? '' : chapter === 'wakes' ? '/wakes' : '/messages')
  const [pages, setPages] = useState<Page[]>(history ? [detail] : [])
  const [problem, setProblem] = useState('')
  const before = pages.at(-1)?.before
  const loading = !problem && (!pages.length || (!!before && pages.length < depth))
  useEffect(() => {
    if (!loading) return
    let live = true
    request<Page>(path + (before ? '?before=' + before : ''))
      .then(page => {
        if (!live) return
        setPages(prev => [...prev, page])
        setProblem('')
      })
      .catch(e => {
        if (live) setProblem(describe(e))
      })
    return () => {
      live = false
    }
  }, [request, path, loading, before])
  const rows = pages.flatMap(entries)
  return (
    <>
      {rows}
      {loading ? (
        <p className="rd-notice rd-loading" role="status">
          正在加载…
        </p>
      ) : problem ? (
        <ReadingError message={problem} retry={() => setProblem('')} />
      ) : !rows.length ? (
        <p className="rd-notice">
          {history
            ? '还没有进度记录。'
            : chapter === 'wakes'
              ? '还没有可查看的唤醒回执。'
              : '这张工单还没有可查看的留言。'}
        </p>
      ) : (
        before && (
          <button className="rd-utility rd-older" onClick={more}>
            加载更早的记录
          </button>
        )
      )}
    </>
  )
}

export function readingHeadline(chapter: Chapter, task?: Task) {
  switch (chapter) {
    case 'summary':
      return '工单总结'
    case 'review':
      if (
        task?.experienceReview?.round === task?.review?.round &&
        task?.experienceReview?.decision === 'changes'
      )
        return '体验退回修改'
      if (task?.stage === 'review' && task.reviewPhase === 'experience') return '待体验审核'
      return task?.review?.decision === 'approved'
        ? '验收通过'
        : task?.review?.decision === 'changes'
          ? '退回修改'
          : '等待审核'
    case 'report':
      return '交付报告'
    case 'history':
      return task?.stage === 'blocked' ? '当前受阻' : task?.stage === 'handoff' ? '等待接手' : '进度与交接'
    case 'discussion':
      return '讨论与补充'
    case 'wakes':
      return '唤醒回执'
    case 'plan':
      return '任务方案'
    case 'guide':
      return '唤醒 Agent'
  }
}

function Summary({ detail: { task: t, events } }: { detail: TaskResult }) {
  const {
    request,
    preview,
    board: { actors },
  } = useHub()
  const [message, setMessage] = useState<DiscussionPage['messages'][number] | null>()
  const [problem, setProblem] = useState('')
  const [retry, again] = useState(0)
  useEffect(() => {
    let active = true
    request<DiscussionPage>('/tasks/' + t.id + '/messages')
      .then(page => {
        if (active) setMessage(page.messages[0] ?? null)
      })
      .catch(e => {
        if (active) setProblem(describe(e))
      })
    return () => {
      active = false
    }
  }, [request, t.id, retry])
  function part(title: string, chapter: Chapter, text: string, by?: string | null, at?: number) {
    return (
      <section className="rd-part">
        <header>
          <h3>{title}</h3>
          <a className="rd-jump" href={readingHash(preview, t.id, chapter)}>
            看全文 ↗
          </a>
        </header>
        {by && at && (
          <div className="rd-attribution">
            {nameOf(actors, by)} · {stamp(at)}
          </div>
        )}
        <Prose text={excerpt(text)} />
      </section>
    )
  }
  const r = t.review
  const note =
    t.stage === 'blocked'
      ? t.blocker || t.note
      : t.note !== r?.summary && t.note !== r?.feedback
        ? t.note
        : ''
  const source = note ? events.find(e => e.message === note) : undefined
  return (
    <div className="rd-summary">
      {t.stage === 'handoff' &&
        t.handoff &&
        part('下一步', 'history', t.handoff.next, t.handoff.from, t.handoff.at)}
      {note && part(t.stage === 'blocked' ? '当前阻碍' : '最新说明', 'history', note, source?.by, source?.at)}
      {r?.decision &&
        r.decidedBy &&
        r.decidedAt &&
        part(
          (r.decision === 'approved' ? (t.workflow ? '技术审核通过' : '验收通过') : '退回修改') +
            (r.mode === 'self' ? ' · 自审' : ''),
          'review',
          r.feedback,
          r.decidedBy,
          r.decidedAt,
        )}
      {t.experienceReview?.decision &&
        t.experienceReview.decidedBy &&
        t.experienceReview.decidedAt &&
        part(
          t.experienceReview.decision === 'changes' ? '体验退回修改' : '体验通过',
          'review',
          t.experienceReview.feedback,
          t.experienceReview.decidedBy,
          t.experienceReview.decidedAt,
        )}
      {r && part(r.decision ? '交付报告' : '已提交，待审核', 'report', r.summary, r.by, r.at)}
      {!r &&
        !note &&
        t.stage !== 'handoff' &&
        part('任务目标', 'plan', t.goal || t.brief, t.author, t.createdAt)}
      {message && part('最新留言', 'discussion', message.text, message.author, message.createdAt)}
      {problem ? (
        <ReadingError
          message={problem}
          retry={() => {
            setProblem('')
            again(n => n + 1)
          }}
        />
      ) : (
        message === undefined && <p className="rd-notice rd-loading">正在读取最新留言…</p>
      )}
      {(r || note || t.stage === 'handoff') &&
        part('任务目标', 'plan', t.goal || t.brief, t.author, t.createdAt)}
    </div>
  )
}

export function ReadContent({
  detail,
  chapter,
  ...pages
}: Pagination & { detail: TaskResult; chapter: Chapter }) {
  const { task: t } = detail
  if (chapter === 'summary') return <Summary detail={detail} />
  const review = t.review
  if (chapter === 'plan')
    return (
      <>
        <Byline by={t.author} at={t.createdAt} label="创建工单" />
        {planParts(t).map(part => (
          <Section key={part.title} {...part} />
        ))}
      </>
    )
  if (chapter === 'report' && review)
    return (
      <>
        <Byline
          by={review.by}
          at={review.at}
          label={'第 ' + review.round + ' 轮提交'}
          text={review.summary}
        />
        <Prose text={review.summary} />
        {review.evidence && <EvidenceNote evidence={review.evidence} label="提交证据绑定" />}
        {!review.decision && <InheritanceNote items={review.reuseCandidates ?? []} />}
        {review.diagnosis && <Section title="重复问题专项诊断" text={review.diagnosis} />}
      </>
    )
  if (chapter === 'review' && review) {
    const label =
      '第 ' +
      review.round +
      ' 轮 · ' +
      (review.mode === 'self' ? '明确自审' : review.to ? '指定审核' : '公共审核')
    return review.decision && review.decidedBy && review.decidedAt ? (
      <>
        <Byline by={review.decidedBy} at={review.decidedAt} label={label} text={review.feedback} />
        <Prose text={review.feedback} />
        {review.verification && <EvidenceNote evidence={review.verification} label="独立技术核验" />}
        <InheritanceNote items={review.inheritedChecks ?? []} confirmed />
        <ObligationResolutionNote items={review.obligationResolutions ?? []} />
        <ObligationsNote task={t} />
        {review.findings && <FindingNote findings={review.findings} />}
        {review.reusedFromRound && (
          <p className="rd-notice">复用第 {review.reusedFromRound} 轮相同技术证据。</p>
        )}
        <ExperienceNote task={t} />
        <ContinuationNote task={t} />
      </>
    ) : (
      <>
        <Byline by={review.by} at={review.at} label={label} />
        <p className="rd-notice">
          交付报告已提交，
          {review.to ? '等待 @' + displayHandle(review.to) + ' 给出审核意见。' : '等待有权审核的成员复核。'}
        </p>
      </>
    )
  }
  if (chapter === 'discussion' || chapter === 'wakes')
    return <Stream chapter={chapter} detail={detail} {...pages} />
  if (chapter === 'history') {
    const latest = detail.events[0]
    const blocker = t.stage === 'blocked' ? t.blocker : ''
    return (
      <>
        {blocker && latest?.message !== blocker && <Section title="当前阻碍" text={blocker} />}
        {t.note &&
          t.note !== blocker &&
          t.note !== latest?.message &&
          t.note !== review?.summary &&
          t.note !== review?.feedback && <Section title="最新说明" text={t.note} />}
        {t.handoff && !detail.events.some(e => e.handoff?.at === t.handoff?.at) && (
          <HandoffText handoff={t.handoff} />
        )}
        <Stream chapter="history" detail={detail} {...pages} />
      </>
    )
  }
  return <p className="rd-notice">这张工单还没有该项记录。</p>
}
