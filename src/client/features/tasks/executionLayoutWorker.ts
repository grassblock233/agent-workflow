/// <reference types="vite/client" />
import ELK from 'elkjs/lib/elk-api';
import workerUrl from 'elkjs/lib/elk-worker.min.js?url';
import {computeExecutionLayout} from './elkExecutionLayout';
import {layoutCache, type LayoutGraph, type LayoutResult} from './executionLayout';

async function computeInWorker(graph: LayoutGraph): Promise<LayoutResult> {
    const worker = new Worker(workerUrl);
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
        const failure = new Promise<never>((_, reject) => {
            worker.addEventListener('error', () => reject(new Error('布局计算线程启动失败')), {once: true});
            worker.addEventListener('messageerror', () => reject(new Error('无法读取布局结果')), {once: true});
            timeout = setTimeout(() => reject(new Error('布局计算超时')), 10000);
        });
        const elk = new ELK({algorithms: ['layered'], workerFactory: () => worker});
        return await Promise.race([computeExecutionLayout(elk, graph), failure]);
    } finally {
        clearTimeout(timeout);
        worker.terminate();
    }
}

export const requestExecutionLayout = layoutCache(computeInWorker);
