import {api, type Run} from './model';

export default function ExecutionResumeButton({run, busy, perform}: {
    run: Run; busy: boolean; perform: (operation: () => Promise<unknown>) => Promise<boolean>;
}) {
    if (!run.canResume) return null;
    return <button type="button" className="tasks-primary" disabled={busy} onClick={() => {
        if (run.resumeRequiresConfirmation && !window.confirm(
            '有模型请求的结果未保存。继续会重发这些请求，可能重复计费；已保存结果的工具操作不会重跑。')) return;
        void perform(() => api.resume(run.runId));
    }}>继续执行</button>;
}
