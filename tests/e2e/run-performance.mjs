import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { readdirSync, readFileSync } from 'node:fs';

const bundle = await build({
  stdin: {
    resolveDir: process.cwd() + '/packages/client/src',
    loader: 'tsx',
    contents: `
    import {useRef,useState} from 'react';
    import {createRoot} from 'react-dom/client';
    import SideCard from './projects/SideCard';
    import {projects} from './api/projects';
    import {createFragmentStore} from './conversation/discussionRows';
    const fragments = createFragmentStore();
    const nodes = ['parent','child'].map(id=>({id,label:id,type:'module',config:{}}));
    const graph = {id:'root', graph:{nodes,edges:[]},history:[],slots:nodes.map(({id})=>({id,node:id,round:1,status:'running'}))};
    const view = {id:'run',graph,interactions:[],discussion:[],status:'running'};
    window.requests = [];
    projects.trace = async (_,run,{node,after,limit})=>{
      window.requests.push(node);
      const rows = node==='parent'?window.rows:[{type:'business',id:'child',nodeInvocationId:'child',detail:{localThought:{reasoning:'检查需求'},reply:{text:'子图内容'}}}];
      return {entries:rows.slice(after,after+limit),next:after+limit,more:after+limit<rows.length};
    };
    window.stream = text=>fragments.publish([['agent',{requestId:'live',nodeInvocationId:'parent',text}]]);
    function App(){
      const [selected,select]=useState();
      const [collapsed,collapse]=useState(false);
      const panelRef=useRef(null);
      const [refreshKey,refresh]=useState(1);
      window.refresh=()=>refresh(n=>n+1);

      return <>
        <button id="select" onClick={()=>select('parent')} onDoubleClick={()=>select('child')}>模块</button>
        <button id="toggle" onClick={()=>collapse(x=>!x)}>切换</button>
        <SideCard {...{panelRef,collapsed,selected,view,frame:graph,mode:'run',tab:'run',projectId:'p',
          types:{nodes:[]},refreshKey,live:true,online:true,fragments}}/>
      </>;
    }
    createRoot(document.querySelector('#app')).render(<App/>);
  `,
  },
  jsx: 'automatic',
  define: { 'process.env.NODE_ENV': '"production"' },
  bundle: true,
  write: false,
});
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM });
const baseline = process.argv.includes('--baseline');
try {
  for (const [size, count] of [
    [100000, 1],
    [1000000, 1],
    [800, 1200],
  ]) {
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.setDefaultTimeout(5000);
    await page.route('http://localhost/', (route) =>
      route.fulfill({ contentType: 'text/html', body: '<div id="app"></div>' }),
    );
    await page.goto('http://localhost/');
    const builtCss = readdirSync('dist/assets')
      .filter((name) => /^index-.*\.css$/.test(name))
      .sort()
      .at(-1);
    assert.ok(builtCss, '先运行 npm run build 生成 dist；性能脚本读取构建后的 Tailwind 样式');
    await page.addStyleTag({
      content:
        readFileSync('dist/assets/' + builtCss, 'utf8') +
        '.process-view{height:500px!important;width:420px}.process-body{height:440px;flex:none}.studio-card{position:static!important}',
    });
    await page.evaluate(
      ([size, count]) => {
        const text = '段落中的文字'.repeat(Math.ceil(size / 6)).slice(0, size);
        window.rows = Array.from({ length: count }, (_, i) => ({
          type: 'business',
          id: String(i),
          time: '',
          nodeInvocationId: 'parent',
          detail: { reply: { text: (i === 0 ? '开头' : '') + text + (i === count - 1 ? '结尾' : '') } },
        }));
      },
      [size, count],
    );
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    await page.waitForSelector('#select');
    const metrics = await page.evaluate(async () => {
      const start = performance.now();
      document.querySelector('#select').click();
      await new Promise(requestAnimationFrame);
      const selection = performance.now() - start;
      let body = document.querySelector('.process-body');
      while (!body?.textContent.includes('结尾') && performance.now() - start < 12000) {
        await new Promise(requestAnimationFrame);
        body = document.querySelector('.process-body');
      }
      return {
        selection,
        ready: performance.now() - start,
        chars: body?.textContent.length,
        rows: body?.querySelectorAll('[data-message-id]').length,
      };
    });
    console.log({ size, count, ...metrics });
    if (!baseline) {
      // 过程列表不再虚拟化：所有稳定 ID 行都保留在 DOM 中，滚动由 content-visibility
      // 与 MessageScroller 承担，因此只断言交互时延与正文可读性，不限制挂载行数。
      assert.ok(metrics.selection < 100 && metrics.ready < 12000 && metrics.rows > 0);
      const body = page.locator('.process-body');
      for (const fraction of [0.75, 0.5, 0.25]) {
        const visible = await body.evaluate(async (el, fraction) => {
          el.scrollTop = el.scrollHeight * fraction;
          for (let i = 0; i < 4; i++) await new Promise(requestAnimationFrame);
          const { top, bottom } = el.getBoundingClientRect();
          return Array.from(el.querySelectorAll('[data-message-id]')).some((row) => {
            const rect = row.getBoundingClientRect();
            return rect.top < bottom && rect.bottom > top && row.textContent.length > 0;
          });
        }, fraction);
        assert.ok(visible, '滚动中间位置应有可读正文');
      }
      // 用键盘 Home 把阅读位置移离底部（MessageScroller 只在用户意图后转入自由滚动），
      // 这样实时片段到达时不会按跟随逻辑自动滚回底部。
      await body.focus();
      await page.keyboard.press('Home');
      await page.waitForFunction(() => document.querySelector('.process-body')?.scrollTop === 0, null, { timeout: 20000 });
      await body.getByText(/开头/).first().waitFor();
      await page.locator('.process-latest').waitFor();
      await page.evaluate(async (repeats) => {
        for (let i = 0; i < 20; i++) {
          window.stream('持续输出'.repeat(repeats));
          await new Promise(requestAnimationFrame);
        }
      }, size === 100000 ? 60 : 1);
      assert.match(await body.textContent(), /开头/);
      const latest = page.getByRole('button', { name: '回到最新（1 条未读）' });
      assert.equal(await latest.innerText(), '');
      const arrow = await latest.boundingBox();
      const panel = await body.boundingBox();
      assert.ok(arrow.width <= 36 && arrow.height <= 36);
      assert.ok(Math.abs(panel.x + panel.width - arrow.x - arrow.width) <= 16);
      assert.ok(Math.abs(panel.y + panel.height - arrow.y - arrow.height) <= 16);
      await latest.click();
      await page.locator('.process-latest').waitFor({ state: 'hidden' });
      await body
        .getByText(/持续输出/)
        .first()
        .waitFor();
      if (count === 1) {
        const refreshes = await page.evaluate(async () => {
          const before = window.requests.length;
          for (let i = 0; i < 6; i++) {
            window.refresh();
            await new Promise(requestAnimationFrame);
          }
          await new Promise((resolve) => setTimeout(resolve, 350));
          return window.requests.length - before;
        });
        assert.equal(refreshes, 1, '短时多个版本合并为一次刷新');
      }
      await page.evaluate(() => document.querySelector('#toggle').click());
      await body.waitFor({ state: 'detached' });
      const calls = await page.evaluate(() => window.requests.length);
      await page.evaluate(async () => {
        window.refresh();
        await new Promise((resolve) => setTimeout(resolve, 300));
        document.querySelector('#toggle').click();
      });
      await page.locator('#select').dblclick();
      await body.getByText('子图内容').waitFor();
      assert.deepEqual(await page.evaluate((n) => window.requests.slice(n), calls), ['child']);
      await body.locator('.process-tools-head').click();
      assert.ok(await body.evaluate(el => el.scrollHeight <= el.clientHeight));
      const jump = page.locator('.process-latest');
      assert.equal(await jump.count(), 0);
      // 收窄视口并向上滚轮（用户意图），让“回到最新”按钮出现；恢复高度后内容不再溢出，按钮消失。
      await body.evaluate(el => el.style.height = '60px');
      await body.hover();
      await page.mouse.wheel(0, -200);
      await jump.waitFor();
      await body.evaluate(el => el.style.removeProperty('height'));
      await jump.waitFor({ state: 'hidden' });
      if (size === 1000000) {
        const session = await page.context().newCDPSession(page);
        const heap = async () => {
          await session.send('HeapProfiler.collectGarbage');
          return (await session.send('Runtime.getHeapUsage')).usedSize;
        };
        const samples = [];
        for (let i = 0; i < 9; i++) {
          await page.locator('#select').click();
          await body.getByText(/结尾/).first().waitFor();
          await page.locator('#select').dblclick();
          await body.getByText('子图内容').waitFor();
          assert.doesNotMatch(await body.innerText(), /结尾/);
          if (i % 3 === 2) samples.push(await heap());
        }
        console.log('切换 3、6、9 轮后 JS 堆字节数', samples);
        assert.ok(samples.at(-1) - samples[0] < 2 * 1024 * 1024);
        await session.detach();
      }
    }
    assert.deepEqual(errors, []);
    await page.close();
  }
} finally {
  await browser.close();
}
