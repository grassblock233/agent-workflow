import {
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import AnswerCard from "./AnswerCard";
import type { ChoiceAnswer } from "../../../shared/conversation";
import Icon from "../../shared/components/Icon";
import { active, nodeNames, type Question, type Snapshot } from "./model";

export function roleOf(snap: Snapshot | undefined, id: string | undefined) {
  return (
    snap?.graph.agents.find((a) => a.id === id)?.role ??
    (id && (nodeNames[id] ?? id)) ??
    "工作流"
  );
}
export function BusinessReply({
  q,
  busy,
  onAnswer,
}: {
  q: Question;
  busy: boolean;
  onAnswer: (q: Question, value: string) => void;
}) {
  const [text, setText] = useState("");
  return (
    <form
      className="wb-reply"
      onSubmit={(e) => {
        e.preventDefault();
        if (text.trim() && !busy) onAnswer(q, text);
      }}
    >
      <textarea
        rows={2}
        aria-label="业务答复"
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder="只回答这条问题…"
      />
      <button
        className="wb-primary"
        type="submit"
        disabled={busy || !text.trim()}
      >
        发送答复
      </button>
    </form>
  );
}
export function Approval({
  q,
  busy,
  onDecision,
}: {
  q: Question;
  busy: boolean;
  onDecision: (q: Question, allow: boolean) => void;
}) {
  const shell = q.requestedScope === "native_shell" || q.command !== undefined;
  const fields = [
    ["调用 ID", q.callId ?? q.id],
    ["发起角色 / 任务", q.agentId ?? q.taskId],
    ["命令", q.command],
    ["执行目录", q.cwd],
    ["来源 URL", q.url],
    ["目标路径", q.path],
    ["申请理由", q.reason],
  ];
  return (
    <section className="wb-approval" aria-label="逐次工具授权">
      <span className="wb-kicker">TOOL REQUEST / 单次授权</span>
      <h4>{shell ? "原生 Shell" : q.url ? "依赖下载" : "工具申请"}</h4>
      <p>{q.question}</p>
      <dl>
        {fields.flatMap(([key, value]) =>
          value !== undefined
            ? [
                <div key={key}>
                  <dt>{key}</dt>
                  <dd>
                    <pre>{value}</pre>
                  </dd>
                </div>,
              ]
            : [],
        )}
      </dl>
      {shell && (
        <p className="wb-warning">
          原生 Shell
          没有沙箱。命令以服务进程用户运行，可访问工作区外的文件和网络。
        </p>
      )}
      <div className="wb-actions">
        <button
          type="button"
          disabled={busy}
          onClick={() => onDecision(q, false)}
        >
          拒绝本次
        </button>
        <button
          type="button"
          className="wb-approve"
          disabled={busy}
          onClick={() => onDecision(q, true)}
        >
          批准本次
        </button>
      </div>
    </section>
  );
}
function Stream({
  label,
  tail,
  children,
}: {
  label: string;
  tail?: string;
  children: ReactNode;
}) {
  const stream = useRef<HTMLDivElement>(null),
    stick = useRef(true);
  useLayoutEffect(() => {
    if (stick.current && stream.current)
      stream.current.scrollTop = stream.current.scrollHeight;
  }, [tail]);
  return (
    <div
      className="wb-stream"
      ref={stream}
      role="region"
      aria-label={label}
      tabIndex={0}
      onScroll={(e) => {
        const el = e.currentTarget;
        stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
      }}
    >
      {children}
    </div>
  );
}
function Bubble({
  speaker,
  label,
  text,
  mine,
  children,
}: {
  speaker: string;
  label: string;
  text: string;
  mine?: boolean;
  children?: ReactNode;
}) {
  return (
    <article className={`wb-bubble-row${mine ? " mine" : ""}`}>
      <span
        className="wb-avatar"
        aria-hidden="true"
        data-color={avatarColor(speaker)}
      >
        {Array.from(speaker)[0]}
      </span>
      <div>
        <div className="wb-bubble-label">
          {speaker} <small>{label}</small>
        </div>
        <p>{text}</p>
        {children}
      </div>
    </article>
  );
}
const entryLabels = {
  agenda: "议程",
  selection: "点名",
  speech: "发言",
  summary: "议题总结",
  disagreement: "未决分歧",
  ruling: "裁决总结",
  verdict: "审查结果",
};

export default function Discussion({
  snap,
  workspace,
  busy,
  onStart,
  onAnswer,
  onDecision,
  onStop,
  onResume,
  auto,
  setAuto,
  text,
  setText,
}: {
  snap?: Snapshot;
  workspace: boolean;
  busy: boolean;
  auto: boolean;
  setAuto: (auto: boolean) => void;
  text: string;
  setText: (text: string) => void;
  onStart: (e: FormEvent) => void;
  onAnswer: (q: Question, value: string | ChoiceAnswer[]) => void;
  onDecision: (q: Question, allow: boolean) => void;
  onStop?: () => void;
  onResume?: () => void;
}) {
  const run = snap?.run;
  const conversation = run?.conversation;
  const entries = conversation?.discussion ?? [];
  const pending = new Map(
    snap?.questions.filter((q) => q.kind === "business").map((q) => [q.id, q]),
  );
  const approvals =
    snap?.questions.filter((q) => q.kind === "tool_approval") ?? [];
  const history = conversation?.questions ?? [];
  const known = new Set(history.map((q) => q.id));
  const questions = [
    ...history,
    ...[...pending.values()]
      .filter((q) => !known.has(q.id))
      .map((q) => ({ ...q, answer: undefined })),
  ];
  const messages = entries.map((e) => ({
    order: e.order ?? 0,
    id: e.id,
    node: (
      <Bubble
        speaker={roleOf(snap, e.speakerId)}
        label={entryLabels[e.kind]}
        text={
          e.text ??
          e.topics?.join("\n") ??
          e.speakerIds?.map((id) => roleOf(snap, id)).join(" → ") ??
          ""
        }
      />
    ),
  }));
  for (const q of questions) {
    const order = "order" in q ? (q.order ?? 0) : 0;
    messages.push({
      order,
      id: q.id,
      node: (
        <Bubble
          speaker={roleOf(snap, q.agentId)}
          label="向你提问"
          text={[
            q.question,
            ...(q.items ?? []).map(
              (i) => `${i.question}\n${i.options.join(" / ")}`,
            ),
          ].join("\n")}
        />
      ),
    });
    if (q.answer !== undefined)
      messages.push({
        order: ("answerOrder" in q ? q.answerOrder : undefined) ?? order,
        id: q.id + "/answer",
        node: <Bubble speaker="你" label="已提交答复" text={q.answer} mine />,
      });
  }
  messages.sort((a, b) => a.order - b.order);
  const waiting = [...pending.values()][0];
  return (
    <section className="analysis-chat" aria-label="需求讨论室">
      <Stream label="对话记录" tail={messages.at(-1)?.id}>
        {conversation?.request && (
          <Bubble
            speaker="你"
            label="原始需求"
            text={conversation.request}
            mine
          />
        )}
        {!run && (
          <div className="wb-empty">
            <div className="wb-empty-symbol">
              <Icon name="sparkles" size={29} />
            </div>
            <h3>先把问题说清楚</h3>
            <p>
              描述目标、约束和验收预期。关键信息不足时，主持人会在这里提问。
            </p>
          </div>
        )}
        {messages.map((m) => (
          <div className="chat-line" key={m.id}>
            {m.node}
          </div>
        ))}
      </Stream>
      {!run ? (
        <form className="wb-composer" onSubmit={onStart}>
          <label htmlFor="requirements">需求描述</label>
          <textarea
            id="requirements"
            rows={4}
            placeholder="例如：我需要一个排班工具，支持按周轮换、冲突提示和 CSV 导出。"
            value={text}
            onChange={(e) => setText(e.target.value)}
            required
          />
          <div className="wb-composer-bottom">
            <label className="wb-checkbox">
              <input
                type="checkbox"
                checked={auto}
                onChange={(e) => setAuto(e.target.checked)}
              />{" "}
              审查通过后自动交接
            </label>
            <button
              className="wb-primary"
              type="submit"
              disabled={!workspace || busy || !text.trim()}
            >
              启动需求分析 <span aria-hidden="true">↗</span>
            </button>
          </div>
          {!workspace && <small>先通过左侧的「选择文件夹」绑定工作区。</small>}
        </form>
      ) : (
        <div className="wb-composer wb-question-list" aria-label="问答状态">
          {waiting &&
            (waiting.items ? (
              <AnswerCard
                key={waiting.id}
                q={waiting}
                busy={busy}
                submit={onAnswer}
              />
            ) : (
              <BusinessReply
                key={waiting.id}
                q={waiting}
                busy={busy}
                onAnswer={onAnswer}
              />
            ))}
          {approvals.map((q) => (
            <Approval key={q.id} q={q} busy={busy} onDecision={onDecision} />
          ))}
          {active(run) ? (
            <button disabled={busy} onClick={onStop}>
              终止
            </button>
          ) : run.status === "cancelled" ? (
            <button disabled={busy} onClick={onResume}>
              从检查点续跑
            </button>
          ) : (
            <small>本次会话已结束</small>
          )}
        </div>
      )}
    </section>
  );
}
function avatarColor(label: string) {
  return [...label].reduce((a, c) => (a + c.codePointAt(0)!) % 4, 0);
}
