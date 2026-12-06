import { useRef, useState } from "react";
import {
  validAnswer,
  type AnswerDraft,
  type ChoiceAnswer,
} from "../../../shared/conversation";
import { api, type Question } from "./model";

export default function AnswerCard({
  q,
  busy,
  submit,
}: {
  q: Question;
  busy: boolean;
  submit: (q: Question, a: ChoiceAnswer[]) => void;
}) {
  const items = q.items!;
  const [draft, setDraft] = useState<AnswerDraft>(
    () => q.draft ?? { index: 0, answers: items.map(() => null) },
  );
  const queue = useRef(Promise.resolve());
  const [error, setError] = useState("");

  function save(next: AnswerDraft) {
    setDraft(next);
    queue.current = queue.current
      .then(() => api.draft(q, next))
      .then(
        () => setError(""),
        () => setError("草稿未保存"),
      );
  }

  const { index, answers } = draft,
    item = items[index],
    value = answers[index];

  function choose(a: ChoiceAnswer) {
    save({ index, answers: answers.map((old, i) => (i === index ? a : old)) });
  }

  return (
    <fieldset className="answer-card" disabled={busy}>
      <legend>{item.question}</legend>
      <small>
        {index + 1} of {items.length}
      </small>
      {item.options.map((option, i) => (
        <label key={i}>
          <input
            name={q.id}
            type="radio"
            checked={!!value && "option" in value && value.option === i}
            onChange={() => choose({ option: i })}
          />
          {option}
        </label>
      ))}
      {!q.purpose && <input
        aria-label="自定义答案"
        placeholder="或输入自己的答案…"
        value={value && "custom" in value ? value.custom : ""}
        onChange={(e) => choose({ custom: e.target.value })}
      />}
      <footer>
        {error && (
          <span role="alert">
            {error}
            <button onClick={() => save(draft)}>重试</button>
          </span>
        )}
        <button
          disabled={!index}
          onClick={() => save({ ...draft, index: index - 1 })}
        >
          上一题
        </button>
        {index + 1 < items.length ? (
          <button
            disabled={!validAnswer(item, value)}
            onClick={() => save({ ...draft, index: index + 1 })}
          >
            下一题
          </button>
        ) : (
          <button
            disabled={!answers.every((a, i) => validAnswer(items[i], a))}
            onClick={() => submit(q, answers as ChoiceAnswer[])}
          >
            提交全部答复
          </button>
        )}
      </footer>
    </fieldset>
  );
}
