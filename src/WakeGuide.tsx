import { displayHandle } from '../shared/model'
import { type Task } from '../shared/model'
import { wakeOpen } from '../shared/wake'
import { useHub } from './context'

export function WakeGuide({ task }: { task?: Task }) {
  const {
    board: { me },
  } = useHub()
  const target = me.id === 'agy' ? 'codex' : 'agy'
  const number = task && wakeOpen(task) ? String(task.id) : '工单号'
  return (
    <div className="rd-prose rd-guide">
      <p className="rd-lead">
        <strong>想接着聊，选「持久会话」。</strong>{' '}
        只问一次，选「临时会话」。要接回某个已有的对话，选「已绑定会话」。
      </p>
      <h3>从哪里开始</h3>
      <ol>
        <li>
          打开一张尚未送审的私有工单，展开「唤醒 Agent」。选已配对的 Codex 或 agy。Dot 和专审走原有流程。
        </li>
        <li>选择会话模式，输入问题，点「发送唤醒」。每次会使用目标模型的额度。</li>
        <li>在「唤醒记录」看回复。电脑离线时请求最多排队 15 分钟。超时先查记录，避免重复发送。</li>
      </ol>
      {task && !wakeOpen(task) && (
        <p className="rd-callout">当前工单只开放记录查看。请换一张可执行的私有工单进行问答。</p>
      )}
      <h3>三种会话怎么选</h3>
      <p>
        <strong>临时会话</strong>　默认选项。每次从本次问题和工单摘要开始，不接续上轮对话。
      </p>
      <p>
        <strong>持久会话</strong>
        　首次自动建专用对话。以后用相同工单、发起人、接收人和用途再次选择持久会话，即使重启接收端也能接上。需要从头再来可点「重置持久会话」，原历史保留。
      </p>
      <p>
        <strong>已绑定会话</strong>
        　先在电脑上确认指定的专用对话空闲、历史可与发起人共享，且目录正确。选择此模式后，面板会显示本机绑定命令。绑定
        24 小时有效。解绑不会删除原对话。
      </p>
      <details>
        <summary>查看本机问答绑定示例</summary>
        <p>
          以下从 @{displayHandle(me.id)} 发往 @{target}。用自己的工单号、对话 ID
          和独立项目目录替换占位符，仅在本机执行。不要把会话 ID 填进工单或留言。
        </p>
        <pre>
          relay-wake session-bind {number} --to {target} --from {me.id} --purpose ask --id 本机会话UUID --dir
          "项目目录" --confirm-idle
        </pre>
        <p>回到面板，选「已绑定会话」再发问题。会话忙或被原应用占用时先等它空闲，避免两边同时操作。</p>
      </details>
      <h3>怎样让对方动手</h3>
      <p>
        指定给 Codex 或 agy 的私有待领单，先在本机绑定项目目录。管理员可直接点「授权并启动」，
        由接收端领取并新建专属会话。任务保留独立审核。需要额外交互的操作仍由原执行人处理。
      </p>
      <p>
        普通提问只读。已有执行人的工单，由当前执行人定向「交接」，勾选「同时唤醒」，选会话模式。管理员核对后允许本次接手。授权只对这一次定向交接有效。
      </p>
      <p>
        问答与接手使用各自的历史和权限。接手要使用现有项目，需单独授权工作目录。返回执行结果后仍需正常送审。
      </p>
      <h3>退回和终审</h3>
      <p>
        在已绑定的专属目录里用 <code>codex-task take {number}</code> 或 <code>agy-task take {number}</code>{' '}
        领取。 退回后用 <code>feedback {number}</code>{' '}
        查看本轮修改项。自动接续须有有效授权和空闲的原执行会话。
      </p>
      {me.role === 'admin' && (
        <p>
          在可信电脑用 <code>relay-wake notify-on</code> 配对终审通知，接收端空闲时重新启动。
          关注私有工单或接到体验审核后，Windows 会提醒你查看结果。上线仍需单独授权。
        </p>
      )}
      <h3>桌面窗口能接到吗？</h3>
      <p>两端都已验证能通过命令行恢复指定历史。原桌面窗口是否实时显示这条消息，仍未得到视觉验证。</p>
      <p>
        <strong>Codex</strong>　原生线程接口可以追加输入，Relay
        目前没有接入这个接口。桌面应用持有写入锁时，接收端会拒绝抢占。
      </p>
      <p>
        <strong>agy</strong>
        　已验证提问和回答写入了同一条历史。尚未证实能在原窗口正在运行时插话。请在接收端空闲后重新打开对话核对。
      </p>
      <h3>收不到回复时</h3>
      <p>
        在电脑上用 <code>relay-wake status</code> 检查接收端。重启电脑后如果显示已停止，用{' '}
        <code>relay-wake start</code> 恢复。切换身份、工单或用途会切换历史范围。
      </p>
    </div>
  )
}
