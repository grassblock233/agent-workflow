import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  TerminalManager,
  createTerminalSpawner,
  type TerminalWatch,
} from '../src/index';
import { terminalFixture } from '../../../tests/fixtures/terminal';

const windows = process.platform === 'win32';

function setup(t: TestContext, prefer?: 'pty' | 'shell') {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'weave terminal host ')));
  const dirA = join(root, '工程 A');
  const dirB = join(root, 'project-b');
  mkdirSync(dirA, { recursive: true });
  mkdirSync(dirB, { recursive: true });
  const manager = new TerminalManager({
    resolveProject: (projectId) => {
      if (projectId === 'p1') return { path: dirA };
      if (projectId === 'p2') return { path: dirB };
      throw Object.assign(new Error('PROJECT_NOT_FOUND'), { code: 'PROJECT_NOT_FOUND' });
    },
    ...terminalFixture(root),
    spawn: createTerminalSpawner({ prefer }),
  });
  t.after(async () => {
    const { failed } = await manager.closeAll();
    assert.deepEqual(failed, []);
    rmSync(root, { recursive: true, force: true });
  });
  return { root, dirA, dirB, manager };
}

class Output {
  private text = '';
  private readonly watch: TerminalWatch;
  constructor(manager: TerminalManager, projectId: string, id: string) {
    this.watch = manager.watch(projectId, 'owner', id, 0, (event) => {
      if (event.type === 'output') this.text += event.data;
    });
    for (const event of this.watch.replay) if (event.type === 'output') this.text += event.data;
  }
  get value() {
    return this.text;
  }
  clear() {
    this.text = '';
  }
  detach() {
    this.watch.detach();
  }
}

function sender(manager: TerminalManager, projectId: string, id: string) {
  let seq = 0;
  return (data: string, advance = true) => {
    seq = advance ? seq + 1 : seq;
    return manager.input(projectId, 'owner', id, { data, seq });
  };
}

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 8000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 30));
  }
  throw Error('等待超时：' + label);
}

async function interruptForeground(send: ReturnType<typeof sender>, output: Output) {
  send('bash -c \'echo __FORE""GROUND__; exec sleep 30\'\n');
  await waitFor(() => output.value.includes('__FOREGROUND__'), '前台命令已开始');
  send('\x03');
  send('echo __ALI""VE__\n');
  await waitFor(() => output.value.includes('__ALIVE__'), 'Ctrl+C 后会话仍可用');
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as { code?: string }).code === 'EPERM';
  }
}

for (const host of ['pty', 'shell'] as const) {
  test(`${host} 使用临时用户目录、配置与历史`, async (t) => {
    const { root, manager } = setup(t, host);
    const home = join(root, 'home');
    if (!windows) {
      for (const startup of ['.bashrc', '.bash_profile']) {
        writeFileSync(join(home, startup), 'touch "$HOME/startup-loaded"\n');
      }
    }
    const session = await manager.create('p1', 'owner');
    if (host === 'pty' && session.host !== 'pty') return t.skip('当前环境无法启动真实 PTY');
    assert.equal(session.host, host);
    const output = new Output(manager, 'p1', session.id);
    const send = sender(manager, 'p1', session.id);
    if (windows) {
      send(`node -p "[process.env.USERPROFILE, process.env.APPDATA, process.env.LOCALAPPDATA, process.env.TEMP].join('|')"\r\n`);
      const expected = [home, join(root, 'config'), join(root, 'data'), join(root, 'tmp')].join('|');
      await waitFor(() => output.value.includes(expected), 'CMD 用户、配置与临时目录');
    } else {
      const history = join(home, '.bash_history');
      const expected = [home, history, join(root, 'config')].join('|');
      send('printf "%s|%s|%s\\n" "$HOME" "$HISTFILE" "$XDG_CONFIG_HOME"; history -a\n');
      await waitFor(() => output.value.includes(expected), 'Bash 用户、历史与配置目录');
      await waitFor(
        () => existsSync(history) && readFileSync(history, 'utf8').includes('history -a'),
        '命令写入临时历史',
      );
      assert.equal(existsSync(join(home, 'startup-loaded')), false);
    }
  });
}

test('真实 PTY：各会话隔离目录、环境与前台信号，尺寸随调整更新', { skip: windows }, async (t) => {
  const { manager, root, dirA, dirB } = setup(t);
  const a = await manager.create('p1', 'owner', { cols: 90, rows: 25 });
  const b = await manager.create('p2', 'owner', { cols: 100, rows: 30 });
  if (a.host !== 'pty') {
    t.skip('当前环境未加载 node-pty，跳过真实 PTY 行为验证');
    return;
  }
  assert.equal(b.host, 'pty');
  const outA = new Output(manager, 'p1', a.id);
  const outB = new Output(manager, 'p2', b.id);
  const sendA = sender(manager, 'p1', a.id);
  const sendB = sender(manager, 'p2', b.id);

  sendA('printf "__PWD__%s__\\n" "$PWD"\n');
  await waitFor(() => outA.value.includes('__PWD__' + dirA + '__'), '会话 A 初始目录');
  sendB('printf "__PWD__%s__\\n" "$PWD"\n');
  await waitFor(() => outB.value.includes('__PWD__' + dirB + '__'), '会话 B 初始目录');
  // A 切换目录与导出变量；B 保持自己的目录与环境。
  outA.clear();
  outB.clear();
  const state = 'printf "__STATE__%s|%s__\\n" "$PWD" "${WEAVE_TERM_TEST:-unset}"\n';
  sendA('cd .. && export WEAVE_TERM_TEST=one\n');
  sendA(state);
  await waitFor(() => outA.value.includes('__STATE__' + root + '|one__'), '会话 A 切换目录并导出变量');
  sendB(state);
  await waitFor(() => outB.value.includes('__STATE__' + dirB + '|unset__'), '会话 B 保持目录和环境');

  // 尺寸：创建值与调整后的值都能被前台程序读到。
  outA.clear();
  sendA('stty size\n');
  await waitFor(() => outA.value.includes('25 90'), '会话 A 初始尺寸');
  manager.resize('p1', 'owner', a.id, { cols: 100, rows: 30 });
  outA.clear();
  sendA('stty size\n');
  await waitFor(() => outA.value.includes('30 100'), '会话 A 调整后尺寸');
  assert.equal(manager.list('p1', 'owner')[0]?.cols, 100);
  assert.equal(manager.list('p2', 'owner')[0]?.cols, 100);

  // Ctrl+C 中断 A 的前台程序；A 的 shell 与 B 会话保持可用。
  outA.clear();
  outB.clear();
  await interruptForeground(sendA, outA);
  const closedA = await manager.close('p1', 'owner', a.id);
  assert.equal(closedA.processEnded, true);
  sendB('echo __STILL_""B__\n');
  await waitFor(() => /__STILL_B__/.test(outB.value), '关闭 A 后 B 仍在运行');
  const closedB = await manager.close('p2', 'owner', b.id);
  assert.equal(closedB.processEnded, true);
  outA.detach();
  outB.detach();
});

test('真实 PTY：关闭会话会结束 shell 及其受管后台进程', { skip: windows }, async (t) => {
  const { manager } = setup(t);
  const terminal = await manager.create('p1', 'owner');
  if (terminal.host !== 'pty') {
    t.skip('当前环境未加载 node-pty，跳过真实 PTY 进程树清理验证');
    return;
  }
  const out = new Output(manager, 'p1', terminal.id);
  const send = sender(manager, 'p1', terminal.id);
  send('sleep 60 & echo "__PID__$!__"\n');
  await waitFor(() => /__PID__\d+__/.test(out.value), '后台进程号');
  const match = /__PID__(\d+)__/.exec(out.value);
  assert.ok(match);
  const pid = Number(match[1]);
  assert.equal(alive(pid), true);
  const closed = await manager.close('p1', 'owner', terminal.id);
  assert.equal(closed.processEnded, true);
  await waitFor(() => !alive(pid), '后台 sleep 进程被回收', 5000);
  assert.equal(manager.list('p1', 'owner').length, 0);
  out.detach();
});

test('降级 shell：保留当前目录、Ctrl+C 中断与尺寸记录，关闭时清理进程', { skip: windows }, async (t) => {
  const { root, manager } = setup(t, 'shell');
  const terminal = await manager.create('p1', 'owner', { cols: 90, rows: 25 });
  assert.equal(terminal.host, 'shell');
  const out = new Output(manager, 'p1', terminal.id);
  const send = sender(manager, 'p1', terminal.id);
  send('cd .. && printf "__PWD__%s__\\n" "$PWD"\n');
  await waitFor(() => out.value.includes('__PWD__' + root + '__'), '降级 shell 切换目录');
  await interruptForeground(send, out);
  const resized = manager.resize('p1', 'owner', terminal.id, { cols: 100, rows: 30 });
  assert.deepEqual(resized, { id: terminal.id, cols: 100, rows: 30 });
  assert.equal(manager.list('p1', 'owner')[0]?.rows, 30);
  const closed = await manager.close('p1', 'owner', terminal.id);
  assert.equal(closed.processEnded, true);
  out.detach();
});
